import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  ChannelsConfigError,
  parseChannelsConfig,
  type ChannelsConfigWire,
  type LarkChannelConfig,
  type TelegramChannelConfig,
} from "../protocol/index.ts";
import type { AllowlistConfig } from "./types.ts";

/**
 * `channels.json` persistence (0016): the wire shapes and validator
 * live in the protocol zone (`src/protocol/channels.ts`, shared with
 * the service admin API and the frontends); this module owns the
 * filesystem side for the `anon channels` command — load, atomic
 * save, the XDG path, and the allowlist projection. Types and the
 * parser are re-exported so existing imports keep working.
 */
export {
  ChannelsConfigError,
  parseChannelsConfig,
  redactChannelsConfig,
} from "../protocol/index.ts";
export type {
  ChannelsConfigWire,
  ChannelsStatusWire,
  LarkChannelConfig,
  LarkChannelStatus,
  TelegramChannelConfig,
  TelegramChannelStatus,
} from "../protocol/index.ts";
export type ChannelsConfig = ChannelsConfigWire;
export type TelegramConfig = TelegramChannelConfig;
export type LarkConfig = LarkChannelConfig;

/** `$XDG_CONFIG_HOME/anon/channels.json`, else `~/.config/anon/channels.json`. */
export function defaultChannelsConfigPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const configHome =
    xdg !== undefined && xdg.trim().length > 0
      ? xdg
      : join(home, ".config");
  return join(configHome, "anon", "channels.json");
}

export interface LoadChannelsConfigOptions {
  path?: string;
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code: unknown = error.code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Load and validate `channels.json`. A missing file yields `{}` (no
 * channels configured); invalid JSON or schema errors throw a
 * {@link ChannelsConfigError} naming the path, without echoing file
 * contents or secrets.
 */
export async function loadChannelsConfig(
  options: LoadChannelsConfigOptions = {},
): Promise<ChannelsConfigWire> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const path = options.path ?? defaultChannelsConfigPath(env, home);

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {};
    }
    throw new ChannelsConfigError([
      `could not read channels config at ${path}: ${errorDetail(error)}`,
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ChannelsConfigError([
      `invalid JSON in channels config at ${path}`,
    ]);
  }

  try {
    return parseChannelsConfig(parsed);
  } catch (error) {
    if (error instanceof ChannelsConfigError) {
      throw new ChannelsConfigError([
        `invalid channels config at ${path}`,
        ...error.issues,
      ]);
    }
    throw error;
  }
}

/** Validate then atomically write channels config (0600, tmp + rename). */
export async function saveChannelsConfig(
  path: string,
  config: ChannelsConfigWire,
): Promise<ChannelsConfigWire> {
  const validated = parseChannelsConfig(config);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, path);
  await chmod(path, 0o600);
  return validated;
}

/** Project the parsed config onto the framework's per-platform allowlists. */
export function allowlistsFromConfig(
  config: ChannelsConfigWire,
): Record<string, AllowlistConfig> {
  const result: Record<string, AllowlistConfig> = {};
  if (config.telegram !== undefined) {
    result["telegram"] = {
      ...(config.telegram.allowChatIds !== undefined
        ? { chatIds: config.telegram.allowChatIds }
        : {}),
      ...(config.telegram.allowUserIds !== undefined
        ? { userIds: config.telegram.allowUserIds }
        : {}),
    };
  }
  if (config.lark !== undefined) {
    result["lark"] = {
      ...(config.lark.allowChatIds !== undefined
        ? { chatIds: config.lark.allowChatIds }
        : {}),
      ...(config.lark.allowUserIds !== undefined
        ? { userIds: config.lark.allowUserIds }
        : {}),
    };
  }
  return result;
}
