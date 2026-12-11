import { fileURLToPath } from "node:url";
import { SessionClient } from "../client/index.ts";
import { discoverServer } from "../client/discovery.ts";
import type { DiscoveredServer } from "../client/discovery.ts";

export type { DiscoveredServer };

/** Dependencies for {@link ensureServer}; every entry is injectable for tests. */
export interface EnsureServerDeps {
  /** Find a running server; defaults to {@link discoverServer}. */
  discover?: () => Promise<DiscoveredServer | null>;
  /** Spawn the resident service detached; defaults to spawning `anon serve`. */
  spawnServer?: () => void;
  /** How long to poll for the spawned server before giving up, in ms. */
  timeoutMs?: number;
  /** Interval between discovery polls, in ms. */
  pollMs?: number;
  /** Wait implementation; defaults to a `setTimeout` promise. */
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_POLL_MS = 50;

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Spawn `anon serve` as a detached child that outlives this one-shot CLI
 * command by design: the resident service must keep running after the
 * command exits. `process.execPath` is the bun binary when invoked via bun.
 */
function defaultSpawnServer(): void {
  const entry = fileURLToPath(new URL("../main.ts", import.meta.url));
  Bun.spawn({
    cmd: [process.execPath, entry, "serve"],
    detached: true,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  }).unref?.();
}

/**
 * Return a running local service, starting one when none is discovered.
 *
 * Discovery (0012) reads the user-only state file written by `anon serve`.
 * When no server is found, one is spawned detached and discovery is polled
 * until the server appears or the timeout elapses. Elapsed polling time is
 * accumulated from the configured poll interval so injected fake sleeps in
 * tests stay deterministic.
 */
export async function ensureServer(
  deps: EnsureServerDeps = {},
): Promise<DiscoveredServer> {
  const discover = deps.discover ?? ((): Promise<DiscoveredServer | null> => discoverServer());
  const spawnServer = deps.spawnServer ?? defaultSpawnServer;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs =
    deps.pollMs !== undefined && deps.pollMs > 0 ? deps.pollMs : DEFAULT_POLL_MS;
  const sleep = deps.sleep ?? defaultSleep;

  const existing = await discover();
  if (existing !== null) {
    return existing;
  }

  spawnServer();

  let waitedMs = 0;
  while (waitedMs < timeoutMs) {
    await sleep(pollMs);
    waitedMs += pollMs;
    const found = await discover();
    if (found !== null) {
      return found;
    }
  }

  throw new Error(
    "timed out waiting for anon serve to start; start it manually with `anon serve`",
  );
}

/** Create the default session client for a discovered server. */
export function createDefaultClient(server: DiscoveredServer): SessionClient {
  return new SessionClient({ baseUrl: server.baseUrl, token: server.token });
}
