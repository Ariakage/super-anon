import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ProtocolEvent } from "../protocol/index.ts";
import { SessionService } from "../runtime/router/session-service.ts";
import type { SessionRunner } from "../runtime/router/types.ts";
import { loadAnonSettings } from "../runtime/settings/store.ts";
import { SessionWatchdog } from "../runtime/watchdog.ts";
import {
  createDefaultComposition,
  type ModelAdminApi,
} from "./composition.ts";
import { loadWebUiAssets, type WebUiAssets } from "./webui.ts";
import {
  ServerAlreadyRunningError,
  createSessionRequestHandler,
} from "./http.ts";

/**
 * Binds the Session API handler from `./http.ts` with `Bun.serve` under
 * the 0012 security rules: `127.0.0.1` only, a random per-start token,
 * and a single instance per user tracked by a user-only (`0600`) state
 * file carrying pid/port/token for same-user local discovery. The token
 * is never logged.
 */

export { ServerAlreadyRunningError } from "./http.ts";

export interface ServeOptions {
  port?: number;
  hostname?: string;
  token?: string;
  service?: SessionService;
  runner?: SessionRunner;
  /** Model/settings admin API override; defaults to the composed admin when neither service nor runner is injected. */
  admin?: ModelAdminApi;
  /** WebUI assets override; `false` disables page serving; default loads+bundles src/web. */
  webUi?: WebUiAssets | false;
  /** Watchdog (V2-04) override; `false` disables it; default resolves the settings file's `watchdog` section, if any. */
  watchdog?: {
    idleTimeoutMs?: number;
    maxRunMs?: number;
    intervalMs?: number;
  } | false;
  stateFilePath?: string;
  logger?: (line: string) => void;
}

export interface RunningServer {
  hostname: string;
  port: number;
  token: string;
  url: string;
  stop(): Promise<void>;
}

export const USAGE = `Usage: anon serve [options]

Starts the resident local service (127.0.0.1 only).

Options:
  --port <port>  Port to listen on (0 selects an ephemeral port)
  --help, -h     Show this help
`;

interface WebSocketData {
  sessionId: string;
  replay?: boolean;
}

/** Generates a per-start token: 32 random bytes, hex-encoded. */
export function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Default single-instance state file: `$XDG_CONFIG_HOME/anon/server.json`
 * when `XDG_CONFIG_HOME` is set, otherwise `~/.config/anon/server.json`.
 */
export function defaultStateFilePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDirectory: string = homedir(),
): string {
  const xdgConfigHome = env["XDG_CONFIG_HOME"];
  if (typeof xdgConfigHome === "string" && xdgConfigHome.length > 0) {
    return join(xdgConfigHome, "anon", "server.json");
  }
  return join(homeDirectory, ".config", "anon", "server.json");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

interface ServerStateFile {
  pid?: unknown;
  port?: unknown;
}

async function readStateFile(
  stateFilePath: string,
): Promise<ServerStateFile | undefined> {
  let text: string;
  try {
    text = await readFile(stateFilePath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) {
    return undefined;
  }
  return {
    pid: parsed["pid"],
    port: parsed["port"],
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but is owned by someone else.
    if (error instanceof Error && "code" in error) {
      return error.code === "EPERM";
    }
    return false;
  }
}

function validPid(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function validPort(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 65535
    ? value
    : undefined;
}

async function removeStateFileIfOurs(
  stateFilePath: string,
  pid: number,
  port: number,
): Promise<void> {
  const current = await readStateFile(stateFilePath);
  if (current === undefined) {
    return;
  }
  if (current.pid === pid && current.port === port) {
    try {
      await unlink(stateFilePath);
    } catch {
      // Already gone or not removable; stopping must still proceed.
    }
  }
}

/**
 * Starts the resident local service.
 *
 * Binds `127.0.0.1` (any other hostname throws), refuses to start when a
 * previous instance's pid is still alive, writes the user-only (`0600`)
 * state file `{pid, port, token, startedAt}` after a successful bind so
 * same-user local clients can discover the service (the file is never
 * logged, and its mode keeps the token to this user), and logs one
 * token-free startup line.
 */
export async function startSessionServer(
  options: ServeOptions = {},
): Promise<RunningServer> {
  const hostname = options.hostname ?? "127.0.0.1";
  if (hostname !== "127.0.0.1") {
    throw new Error(
      `unsupported hostname "${hostname}": anon serve listens on 127.0.0.1 only`,
    );
  }

  const requestedPort = options.port ?? 0;
  if (
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  ) {
    throw new Error(`invalid port ${String(requestedPort)}: expected an integer in 0..65535`);
  }

  let token: string;
  if (options.token !== undefined) {
    if (typeof options.token !== "string" || options.token.trim().length === 0) {
      throw new TypeError("token must be a non-empty string");
    }
    token = options.token;
  } else {
    token = generateToken();
  }

  const logger: (line: string) => void =
    options.logger ?? ((line: string): void => console.log(line));
  const safeLog = (line: string): void => {
    try {
      logger(line);
    } catch {
      // A broken logger must not break serving.
    }
  };

  let service: SessionService;
  let admin = options.admin;
  if (options.service !== undefined) {
    service = options.service;
  } else if (options.runner !== undefined) {
    service = new SessionService({ runner: options.runner });
  } else {
    const composed = await createDefaultComposition();
    service = new SessionService({ runner: composed.runner });
    admin ??= composed.admin;
  }

  const stateFilePath = options.stateFilePath ?? defaultStateFilePath();
  if (typeof stateFilePath !== "string" || stateFilePath.length === 0) {
    throw new TypeError("stateFilePath must be a non-empty string");
  }

  const existing = await readStateFile(stateFilePath);
  if (existing !== undefined) {
    const existingPid = validPid(existing.pid);
    if (existingPid !== undefined && isPidAlive(existingPid)) {
      const existingPort = validPort(existing.port);
      throw new ServerAlreadyRunningError(
        `anon serve is already running (pid ${existingPid}, port ${String(existingPort ?? "unknown")})`,
        {
          pid: existingPid,
          ...(existingPort !== undefined ? { port: existingPort } : {}),
        },
      );
    }
    // Stale or unparseable state: proceed; the file is overwritten after bind.
  }

  const webUi =
    options.webUi === false
      ? undefined
      : (options.webUi ?? (await loadWebUiAssets()));
  const handler = createSessionRequestHandler({
    service,
    token,
    logger,
    ...(webUi !== undefined ? { webUi } : {}),
    ...(admin !== undefined ? { admin } : {}),
  });
  const subscriptions = new WeakMap<object, () => void>();

  const server = Bun.serve<WebSocketData>({
    hostname,
    port: requestedPort,
    fetch: (request, bunServer) => handler(request, bunServer),
    websocket: {
      open(ws) {
        const { sessionId, replay } = ws.data;
        let unsubscribe: () => void;
        try {
          unsubscribe = service.subscribe(
            sessionId,
            (event: ProtocolEvent) => {
              try {
                ws.send(JSON.stringify(event));
              } catch {
                // One dead socket must not break publishing.
              }
            },
            replay === true ? { replay: true } : undefined,
          );
        } catch {
          try {
            ws.close();
          } catch {
            // Nothing else to do for an already-broken socket.
          }
          return;
        }
        subscriptions.set(ws, unsubscribe);
      },
      close(ws) {
        const unsubscribe = subscriptions.get(ws);
        if (unsubscribe !== undefined) {
          subscriptions.delete(ws);
          unsubscribe();
        }
      },
    },
  });

  const actualPort: unknown = server.port;
  if (typeof actualPort !== "number" || !Number.isInteger(actualPort)) {
    try {
      await server.stop(true);
    } catch {
      // Best-effort cleanup before reporting the bind failure.
    }
    throw new Error("anon serve failed to determine its listening port");
  }

  // Watchdog (V2-04): resolved after a successful bind, as a startup-only
  // snapshot (explicit option, else the settings file; a load failure
  // disables it rather than failing startup). Started below only after
  // the state file is written, so a failed startup leaves no timer.
  let watchdog: SessionWatchdog | undefined;
  const makeWatchdog = (settings: {
    idleTimeoutMs?: number;
    maxRunMs?: number;
    intervalMs?: number;
  }): SessionWatchdog =>
    new SessionWatchdog({
      ...settings,
      listActiveRuns: (): ReturnType<SessionService["listActiveRuns"]> =>
        service.listActiveRuns(),
      cancelRun: (sessionId: string): ReturnType<SessionService["cancelSession"]> =>
        service.cancelSession(sessionId),
      recordDecision: (sessionId: string, summary: string): boolean =>
        service.recordSystemDecision(sessionId, summary),
      logger: safeLog,
    });
  try {
    if (options.watchdog === false) {
      watchdog = undefined;
    } else if (options.watchdog !== undefined) {
      watchdog = makeWatchdog(options.watchdog);
    } else {
      try {
        const loaded = await loadAnonSettings();
        if (loaded.watchdog !== undefined) {
          watchdog = makeWatchdog(loaded.watchdog);
        }
      } catch {
        watchdog = undefined;
      }
    }
  } catch (error) {
    try {
      await server.stop(true);
    } catch {
      // Best-effort cleanup; the watchdog error is the reported failure.
    }
    throw error;
  }

  try {
    await mkdir(dirname(stateFilePath), { recursive: true });
    const payload = {
      pid: process.pid,
      port: actualPort,
      token,
      startedAt: new Date().toISOString(),
    };
    await writeFile(stateFilePath, `${JSON.stringify(payload)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    // `mode` only applies on creation; enforce it on stale-file overwrite.
    await chmod(stateFilePath, 0o600);
  } catch (error) {
    try {
      await server.stop(true);
    } catch {
      // Best-effort cleanup; the write error is the reported failure.
    }
    throw error;
  }

  watchdog?.start();
  safeLog(`anon serve listening on http://127.0.0.1:${actualPort}`);

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    stopped = true;
    await watchdog?.stop();
    await removeStateFileIfOurs(stateFilePath, process.pid, actualPort);
    try {
      await server.stop(true);
    } catch {
      // Stopping is best-effort and idempotent from the caller's view.
    }
  };

  return {
    hostname,
    port: actualPort,
    token,
    url: `http://127.0.0.1:${actualPort}`,
    stop,
  };
}

function parsePortValue(value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new Error(`invalid --port value "${value}": expected an integer in 0..65535`);
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid --port value "${value}": expected an integer in 0..65535`);
  }
  return port;
}

/**
 * Parses `anon serve` arguments: `--port <n>` (or `--port=<n>`) and
 * `--help`/`-h`. Unknown arguments and bad ports throw.
 */
export function parseServeArgs(args: readonly string[]): {
  port?: number;
  help?: boolean;
} {
  let port: number | undefined;
  let help = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--port") {
      const value = args[index + 1];
      if (value === undefined) {
        throw new Error("--port requires a value");
      }
      index += 1;
      port = parsePortValue(value);
    } else if (arg.startsWith("--port=")) {
      const value = arg.slice("--port=".length);
      if (value.length === 0) {
        throw new Error("--port requires a value");
      }
      port = parsePortValue(value);
    } else {
      throw new Error(`unknown serve argument: ${arg}`);
    }
  }
  return {
    ...(port !== undefined ? { port } : {}),
    ...(help ? { help: true } : {}),
  };
}

export interface RunServeDeps {
  start?: typeof startSessionServer;
  logger?: (line: string) => void;
}

/**
 * Entry point behind `anon serve` (called from `main.ts`).
 *
 * On `--help` it logs {@link USAGE} and then throws with the usage text
 * as the message, so the top-level entry point reports it and exits 1;
 * that double-reporting is accepted for now. Otherwise it starts the
 * service and returns the running server; the process stays alive
 * because `Bun.serve` keeps the event loop running.
 */
export async function runServe(
  args: readonly string[],
  deps?: RunServeDeps,
): Promise<RunningServer> {
  const logger: (line: string) => void =
    deps?.logger ?? ((line: string): void => console.log(line));
  const parsed = parseServeArgs(args);
  if (parsed.help === true) {
    try {
      logger(USAGE);
    } catch {
      // The thrown usage text below is the authoritative report.
    }
    throw new Error(USAGE);
  }
  const start = deps?.start ?? startSessionServer;
  return start({
    ...(parsed.port !== undefined ? { port: parsed.port } : {}),
    logger,
  });
}
