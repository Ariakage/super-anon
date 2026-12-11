import { watch as fsWatch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import type { MagpieConfig } from "./types.ts";
import {
  loadMagpieConfig,
  magpieConfigPaths,
  type LoadMagpieConfigOptions,
} from "./load.ts";

/** Injectable file watcher: subscribe to `path`, call `listener` on change. */
export type WatchFn = (
  path: string,
  listener: () => void,
) => { close(): void };

export interface MagpieWatcher {
  /**
   * Load the current config (throwing {@link ../load.ts#MagpieConfigError}
   * when the file present at start is invalid), subscribe to file changes,
   * and return the loaded config (`null` when Magpie is not connected).
   */
  start(): Promise<MagpieConfig | null>;
  /** The last valid config, or `null` when not connected / not started. */
  current(): MagpieConfig | null;
  /**
   * Register a handler for applied changes. Handlers run after
   * {@link current} already reflects `next`. Returns an unsubscribe
   * function.
   */
  onChange(
    handler: (next: MagpieConfig | null, previous: MagpieConfig | null) => void,
  ): () => void;
  /**
   * Register a handler for reload failures (for example an invalid file,
   * where the last valid config stays in use). Returns an unsubscribe
   * function.
   */
  onError(handler: (error: unknown) => void): () => void;
  /** Close the watcher and drop all handlers. Idempotent. */
  stop(): Promise<void>;
}

export interface CreateMagpieWatcherOptions {
  /** Explicit config path; overrides the XDG/home default. */
  path?: string;
  /** Environment used for the default path; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Home directory for the default path; defaults to `os.homedir()`. */
  home?: string;
  /** Debounce window for bursts of file events, in ms. Defaults to 50. */
  debounceMs?: number;
  /** File-watching primitive; defaults to a `node:fs` `watch` adapter. */
  watchFn?: WatchFn;
}

/**
 * Default watcher on `node:fs` `watch`. Watching the containing directory
 * (rather than the file itself) also observes the file being created,
 * deleted, or replaced; events for other files are ignored.
 */
function defaultWatchFn(path: string, listener: () => void): { close(): void } {
  const directory = dirname(path);
  const fileName = basename(path);
  try {
    const watcher = fsWatch(directory, (_event, changed) => {
      if (changed === null || changed.toString() === fileName) {
        listener();
      }
    });
    // A watcher error (for example the directory going away) must not crash
    // the host process; it simply delivers no further events.
    watcher.on("error", () => {});
    return {
      close: () => {
        watcher.close();
      },
    };
  } catch {
    // The containing directory does not exist yet, so the config file
    // cannot either. Deliver no events until the watcher is restarted
    // (start() again after stop()).
    return {
      close: () => {},
    };
  }
}

function configsEqual(
  a: MagpieConfig | null,
  b: MagpieConfig | null,
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Watch `magpie.json` and hot-reload it (0003). Semantics, per the proposal
 * recorded in 0003:
 *
 * - `start()` performs the initial load — an invalid initial file throws
 *   and nothing is subscribed — then subscribes to file changes.
 * - Changes are debounced, reloaded, and applied from the next change
 *   event on: consumers that already captured {@link MagpieWatcher.current}
 *   keep using the old config (in-flight requests are not disturbed).
 * - An invalid file on reload notifies `onError` handlers, keeps the last
 *   valid `current()`, and fires no `onChange`.
 * - With no explicit path, loading follows {@link magpieConfigPaths}
 *   (XDG first, `~/.config` fallback) and every candidate path is
 *   watched, so a file appearing at either location is applied.
 * - A deleted file is a disconnection: the next config is `null` and
 *   `onChange` fires.
 * - `stop()` closes the underlying watcher, unsubscribes every handler,
 *   is idempotent, and prevents any further events.
 */
export function createMagpieWatcher(
  options: CreateMagpieWatcherOptions = {},
): MagpieWatcher {
  const debounceMs = options.debounceMs ?? 50;
  if (!Number.isFinite(debounceMs) || debounceMs < 0) {
    throw new RangeError("debounceMs must be a non-negative finite number");
  }
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const loadOptions: LoadMagpieConfigOptions =
    options.path !== undefined ? { path: options.path } : { env, home };
  const paths =
    options.path !== undefined
      ? [options.path]
      : magpieConfigPaths(env, home);
  const watchFn = options.watchFn ?? defaultWatchFn;

  const changeHandlers = new Set<
    (next: MagpieConfig | null, previous: MagpieConfig | null) => void
  >();
  const errorHandlers = new Set<(error: unknown) => void>();

  let currentConfig: MagpieConfig | null = null;
  let handles: { close(): void }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  // Reloads are serialized on this chain so a slow reload cannot be
  // overtaken by a newer one applying out of order.
  let reloadChain: Promise<void> = Promise.resolve();
  let startPromise: Promise<MagpieConfig | null> | null = null;

  const notifyError = (error: unknown): void => {
    for (const handler of [...errorHandlers]) {
      try {
        handler(error);
      } catch {
        // An error handler must not break watching or other handlers.
      }
    }
  };

  const notifyChange = (
    next: MagpieConfig | null,
    previous: MagpieConfig | null,
  ): void => {
    for (const handler of [...changeHandlers]) {
      try {
        handler(next, previous);
      } catch (error) {
        notifyError(error);
      }
    }
  };

  const reloadOnce = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    let next: MagpieConfig | null;
    try {
      next = await loadMagpieConfig(loadOptions);
    } catch (error) {
      if (!stopped) {
        notifyError(error);
      }
      return;
    }
    if (stopped) {
      return;
    }
    const previous = currentConfig;
    if (configsEqual(next, previous)) {
      return;
    }
    currentConfig = next;
    notifyChange(next, previous);
  };

  const scheduleReload = (): void => {
    if (stopped) {
      return;
    }
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      reloadChain = reloadChain.then(reloadOnce, reloadOnce);
    }, debounceMs);
  };

  return {
    start(): Promise<MagpieConfig | null> {
      if (handles.length > 0) {
        return Promise.resolve(currentConfig);
      }
      if (startPromise !== null) {
        return startPromise;
      }
      stopped = false;
      startPromise = (async (): Promise<MagpieConfig | null> => {
        try {
          const initial = await loadMagpieConfig(loadOptions);
          if (stopped) {
            return initial;
          }
          currentConfig = initial;
          handles = paths.map((candidate) => watchFn(candidate, scheduleReload));
          return currentConfig;
        } finally {
          startPromise = null;
        }
      })();
      return startPromise;
    },

    current(): MagpieConfig | null {
      return currentConfig;
    },

    onChange(handler): () => void {
      changeHandlers.add(handler);
      return () => {
        changeHandlers.delete(handler);
      };
    },

    onError(handler): () => void {
      errorHandlers.add(handler);
      return () => {
        errorHandlers.delete(handler);
      };
    },

    async stop(): Promise<void> {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const toClose = handles;
      handles = [];
      changeHandlers.clear();
      errorHandlers.clear();
      for (const handle of toClose) {
        handle.close();
      }
    },
  };
}
