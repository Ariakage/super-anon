import { SessionClient } from "../client/index.ts";
import { discoverServer } from "../client/discovery.ts";
import type { DiscoveredServer } from "../client/discovery.ts";
import { createSessionClientBridge } from "./bridge.ts";
import {
  allowlistsFromConfig,
  loadChannelsConfig,
} from "./config.ts";
import type { ChannelsConfig } from "./config.ts";
import { ChannelRuntime } from "./framework.ts";
import { LarkAdapter } from "./lark.ts";
import { openChannelStore, defaultAnonDbPath } from "./store.ts";
import { TelegramAdapter } from "./telegram.ts";
import type { ChannelAdapter } from "./types.ts";

export * from "./types.ts";
export * from "./store.ts";
export * from "./bridge.ts";
export * from "./framework.ts";
export * from "./telegram.ts";
export * from "./lark.ts";
export * from "./config.ts";

export interface RunChannelsDeps {
  discover?: () => Promise<DiscoveredServer | null>;
  createClient?: (server: DiscoveredServer) => SessionClient;
  loadConfig?: () => Promise<ChannelsConfig>;
  dbPath?: string;
  signal?: AbortSignal;
  logger?: (line: string) => void;
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * Run the configured channel adapters against a running `anon serve`
 * until aborted (the injected signal, or SIGINT/SIGTERM when none is
 * given). Like the TUI, this discovers the service but does not
 * auto-start it: when none is found it fails with instructions.
 *
 * Telegram and/or Lark adapters start when their config sections are
 * present; with neither configured this fails like a missing service.
 */
export async function runChannels(deps: RunChannelsDeps = {}): Promise<number> {
  const discover =
    deps.discover ??
    ((): Promise<DiscoveredServer | null> => discoverServer());
  const server = await discover();
  if (server === null) {
    throw new Error(
      "no running anon serve found; start it with `anon serve` (or run any `anon run` command first)",
    );
  }
  const client =
    deps.createClient !== undefined
      ? deps.createClient(server)
      : new SessionClient({ baseUrl: server.baseUrl, token: server.token });
  const config =
    deps.loadConfig !== undefined
      ? await deps.loadConfig()
      : await loadChannelsConfig();

  const telegramConfig = config.telegram;
  const larkConfig = config.lark;
  if (telegramConfig === undefined && larkConfig === undefined) {
    throw new Error("no channels configured");
  }

  const store = openChannelStore(deps.dbPath ?? defaultAnonDbPath());
  try {
    const adapters: ChannelAdapter[] = [];
    if (telegramConfig !== undefined) {
      const rawOffset = store.getKv("telegram.offset");
      const parsedOffset =
        rawOffset !== undefined ? Number.parseInt(rawOffset, 10) : undefined;
      adapters.push(
        new TelegramAdapter({
          botToken: telegramConfig.botToken,
          ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
          ...(parsedOffset !== undefined && Number.isInteger(parsedOffset)
            ? { initialOffset: parsedOffset }
            : {}),
          onOffset: (offset: number): void => {
            store.setKv("telegram.offset", String(offset));
          },
        }),
      );
    }
    if (larkConfig !== undefined) {
      adapters.push(
        new LarkAdapter({
          appId: larkConfig.appId,
          appSecret: larkConfig.appSecret,
          ...(larkConfig.region !== undefined
            ? { region: larkConfig.region }
            : {}),
          ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
        }),
      );
    }

    const bridge = createSessionClientBridge(client);
    const runtime = new ChannelRuntime({
      adapters,
      bridge,
      store,
      allowlists: allowlistsFromConfig(config),
      ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    });
    await runtime.start();
    try {
      if (deps.signal !== undefined) {
        await waitForAbort(deps.signal);
      } else {
        const controller = new AbortController();
        const onSignal = (): void => controller.abort();
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
        try {
          await waitForAbort(controller.signal);
        } finally {
          process.removeListener("SIGINT", onSignal);
          process.removeListener("SIGTERM", onSignal);
        }
      }
    } finally {
      await runtime.stop();
    }
    return 0;
  } finally {
    store.close();
  }
}
