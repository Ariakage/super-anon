import { SessionClient } from "../client/index.ts";
import { discoverServer } from "../client/discovery.ts";
import type { DiscoveredServer } from "../client/discovery.ts";
import { TuiApp } from "./app.ts";
import type { TuiSessionClient } from "./app.ts";
import { runTerminal } from "./terminal.ts";

export * from "./app.ts";
export * from "./terminal.ts";

export interface RunTuiDeps {
  discover?: () => Promise<DiscoveredServer | null>;
  createClient?: (server: DiscoveredServer) => TuiSessionClient;
  stdin?: AsyncIterable<Uint8Array>;
  write?: (text: string) => void;
  setRawMode?: (raw: boolean) => void;
  width?: number;
  height?: number;
}

function defaultSetRawMode(): ((raw: boolean) => void) | undefined {
  const stdin: { isTTY?: boolean; setRawMode?: (raw: boolean) => void } =
    process.stdin;
  if (stdin.isTTY !== true || typeof stdin.setRawMode !== "function") {
    return undefined;
  }
  return (raw: boolean) => {
    stdin.setRawMode?.(raw);
  };
}

/**
 * Run the interactive TUI against a running `anon serve`. The TUI does not
 * spawn the service itself; when none is found it fails with instructions
 * to start one (any client command ensures the service is up).
 */
export async function runTui(deps: RunTuiDeps = {}): Promise<number> {
  const discover = deps.discover ?? ((): Promise<DiscoveredServer | null> => discoverServer());
  const server = await discover();
  if (server === null) {
    throw new Error(
      "no running anon serve found; start it with `anon serve` (or run any `anon run` command first)",
    );
  }
  const client: TuiSessionClient =
    deps.createClient !== undefined
      ? deps.createClient(server)
      : new SessionClient({ baseUrl: server.baseUrl, token: server.token });
  const app = new TuiApp({ client });
  await app.init();
  const setRawMode = deps.setRawMode ?? defaultSetRawMode();
  try {
    return await runTerminal({
      app,
      stdin: deps.stdin ?? process.stdin,
      write: deps.write ?? ((text: string) => void process.stdout.write(text)),
      ...(setRawMode !== undefined ? { setRawMode } : {}),
      ...(deps.width !== undefined ? { width: deps.width } : {}),
      ...(deps.height !== undefined ? { height: deps.height } : {}),
    });
  } finally {
    await app.close().catch(() => undefined);
  }
}
