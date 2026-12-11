import { createCliRenderer, type CliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { SessionClient } from "../client/index.ts";
import { discoverServer, type DiscoveredServer } from "../client/discovery.ts";
import { AnonTuiApp } from "./App.tsx";
import { TuiApp, type TuiSessionClient } from "./state.ts";

export * from "./commands.ts";
export * from "./state.ts";
export { AnonTuiApp } from "./App.tsx";

/**
 * Runs the full-screen OpenTUI interface against a running `anon serve`.
 * The TUI never starts the service itself (that is the CLI's ensure
 * job): without a discovered server it fails with guidance.
 */
export interface RunTuiDeps {
  discover?: () => Promise<DiscoveredServer | null>;
  createClient?: (server: DiscoveredServer) => TuiSessionClient;
  createRenderer?: () => Promise<CliRenderer>;
  signal?: AbortSignal;
}

export async function runTui(deps: RunTuiDeps = {}): Promise<number> {
  const server = await (deps.discover ?? discoverServer)();
  if (server === null) {
    throw new Error(
      "no running anon serve found; start it with `anon serve` (or run any `anon run` command first)",
    );
  }
  const client: TuiSessionClient =
    deps.createClient?.(server) ??
    new SessionClient({ baseUrl: server.baseUrl, token: server.token });
  const state = new TuiApp({ client });
  await state.init();

  const renderer =
    deps.createRenderer !== undefined
      ? await deps.createRenderer()
      : await createCliRenderer();
  const root = createRoot(renderer);

  let resolveDone: (code: number) => void = () => undefined;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  let finished = false;
  const quit = async (): Promise<void> => {
    if (finished) {
      return;
    }
    finished = true;
    try {
      root.unmount();
    } catch {
      // Renderer may already be gone.
    }
    try {
      await renderer.destroy();
    } catch {
      // Preserve the original exit path.
    }
    await state.close().catch(() => undefined);
    resolveDone(0);
  };

  const onSignalAbort = (): void => {
    void quit();
  };
  deps.signal?.addEventListener("abort", onSignalAbort, { once: true });
  const onSigint = (): void => {
    void quit();
  };
  const onSigterm = (): void => {
    void quit();
  };
  if (deps.signal === undefined) {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
  }

  try {
    root.render(<AnonTuiApp state={state} onQuit={() => void quit()} />);
    return await done;
  } finally {
    deps.signal?.removeEventListener("abort", onSignalAbort);
    if (deps.signal === undefined) {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
  }
}
