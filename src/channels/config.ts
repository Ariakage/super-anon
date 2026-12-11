import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AllowlistConfig } from "./types.ts";

/**
 * `channels.json` configuration (0016): per-platform credentials and
 * allowlists. Issue messages name fields only — secret values are never
 * echoed into errors.
 */

export interface TelegramConfig {
  botToken: string;
  allowChatIds?: readonly string[];
  allowUserIds?: readonly string[];
}

export interface LarkConfig {
  appId: string;
  appSecret: string;
  region?: "feishu" | "lark";
  allowChatIds?: readonly string[];
  allowUserIds?: readonly string[];
}

export interface ChannelsConfig {
  telegram?: TelegramConfig;
  lark?: LarkConfig;
}

export class ChannelsConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      issues.length > 0
        ? `Invalid channels config: ${issues.join("; ")}`
        : "Invalid channels config",
    );
    this.name = "ChannelsConfigError";
    this.issues = [...issues];
  }
}

const ROOT_KEYS: ReadonlySet<string> = new Set(["telegram", "lark"]);
const TELEGRAM_KEYS: ReadonlySet<string> = new Set([
  "botToken",
  "allowChatIds",
  "allowUserIds",
]);
const LARK_KEYS: ReadonlySet<string> = new Set([
  "appId",
  "appSecret",
  "region",
  "allowChatIds",
  "allowUserIds",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function checkUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  issues: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      issues.push(`${label} has unknown key "${key}"`);
    }
  }
}

function requiredString(
  record: Record<string, unknown>,
  field: string,
  label: string,
  issues: string[],
): string | undefined {
  const value: unknown = record[field];
  if (!isNonEmptyString(value)) {
    issues.push(`${label}.${field} is required and must be a non-empty string`);
    return undefined;
  }
  return value;
}

function allowList(
  record: Record<string, unknown>,
  field: string,
  label: string,
  issues: string[],
): readonly string[] | undefined {
  const value: unknown = record[field];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    issues.push(`${label}.${field} must be an array of non-empty strings`);
    return undefined;
  }
  const result: string[] = [];
  let valid = true;
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = value[index];
    if (!isNonEmptyString(entry)) {
      issues.push(`${label}.${field}[${index}] must be a non-empty string`);
      valid = false;
    } else {
      result.push(entry);
    }
  }
  return valid ? result : undefined;
}

/**
 * Validate untrusted input as a channels config. Collects all issues
 * and throws one {@link ChannelsConfigError}; secret values never
 * appear in issue messages.
 */
export function parseChannelsConfig(input: unknown): ChannelsConfig {
  const issues: string[] = [];

  if (!isPlainObject(input)) {
    throw new ChannelsConfigError([
      "root must be a plain object with optional telegram/lark sections",
    ]);
  }
  checkUnknownKeys(input, ROOT_KEYS, "root", issues);

  let telegram: TelegramConfig | undefined;
  const rawTelegram: unknown = input["telegram"];
  if (rawTelegram !== undefined) {
    if (!isPlainObject(rawTelegram)) {
      issues.push("telegram must be a plain object");
    } else {
      checkUnknownKeys(rawTelegram, TELEGRAM_KEYS, "telegram", issues);
      const botToken = requiredString(
        rawTelegram,
        "botToken",
        "telegram",
        issues,
      );
      const allowChatIds = allowList(
        rawTelegram,
        "allowChatIds",
        "telegram",
        issues,
      );
      const allowUserIds = allowList(
        rawTelegram,
        "allowUserIds",
        "telegram",
        issues,
      );
      if (botToken !== undefined) {
        telegram = {
          botToken,
          ...(allowChatIds !== undefined ? { allowChatIds } : {}),
          ...(allowUserIds !== undefined ? { allowUserIds } : {}),
        };
      }
    }
  }

  let lark: LarkConfig | undefined;
  const rawLark: unknown = input["lark"];
  if (rawLark !== undefined) {
    if (!isPlainObject(rawLark)) {
      issues.push("lark must be a plain object");
    } else {
      checkUnknownKeys(rawLark, LARK_KEYS, "lark", issues);
      const appId = requiredString(rawLark, "appId", "lark", issues);
      const appSecret = requiredString(rawLark, "appSecret", "lark", issues);
      const regionRaw: unknown = rawLark["region"];
      let region: "feishu" | "lark" | undefined;
      if (regionRaw !== undefined) {
        if (regionRaw === "feishu" || regionRaw === "lark") {
          region = regionRaw;
        } else {
          issues.push('lark.region must be "feishu" or "lark"');
        }
      }
      const allowChatIds = allowList(rawLark, "allowChatIds", "lark", issues);
      const allowUserIds = allowList(rawLark, "allowUserIds", "lark", issues);
      if (appId !== undefined && appSecret !== undefined) {
        lark = {
          appId,
          appSecret,
          ...(region !== undefined ? { region } : {}),
          ...(allowChatIds !== undefined ? { allowChatIds } : {}),
          ...(allowUserIds !== undefined ? { allowUserIds } : {}),
        };
      }
    }
  }

  if (issues.length > 0) {
    throw new ChannelsConfigError(issues);
  }

  return {
    ...(telegram !== undefined ? { telegram } : {}),
    ...(lark !== undefined ? { lark } : {}),
  };
}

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
): Promise<ChannelsConfig> {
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

/** Project the parsed config onto the framework's per-platform allowlists. */
export function allowlistsFromConfig(
  config: ChannelsConfig,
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
