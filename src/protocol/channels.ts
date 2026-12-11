/**
 * Chat-channel configuration wire types (0016): `channels.json`
 * carries per-platform credentials and allowlists. The shapes and
 * the validator live here in the protocol zone (pure, no I/O) so the
 * channels runtime, the local service's admin API, and every
 * frontend share exactly one definition; filesystem load/save stays
 * with each zone that needs it. Issue messages name fields only —
 * secret values are never echoed into errors.
 */

export interface TelegramChannelConfig {
  botToken: string;
  allowChatIds?: readonly string[];
  allowUserIds?: readonly string[];
}

export interface LarkChannelConfig {
  appId: string;
  appSecret: string;
  region?: "feishu" | "lark";
  allowChatIds?: readonly string[];
  allowUserIds?: readonly string[];
}

export interface ChannelsConfigWire {
  telegram?: TelegramChannelConfig;
  lark?: LarkChannelConfig;
}

/**
 * Secret-free projection of {@link ChannelsConfigWire} for admin
 * reads: configured flags, allowlists, and the Lark region/app-id
 * tail. Bot tokens and app secrets never cross this boundary.
 */
export interface TelegramChannelStatus {
  configured: boolean;
  allowChatIds?: readonly string[];
  allowUserIds?: readonly string[];
}

export interface LarkChannelStatus {
  configured: boolean;
  /** Last 4 characters of the app id, when configured. */
  appIdTail?: string;
  region?: "feishu" | "lark";
  allowChatIds?: readonly string[];
  allowUserIds?: readonly string[];
}

export interface ChannelsStatusWire {
  telegram: TelegramChannelStatus;
  lark: LarkChannelStatus;
}

/** Project a parsed channels config onto its secret-free status. */
export function redactChannelsConfig(
  config: ChannelsConfigWire,
): ChannelsStatusWire {
  const telegram = config.telegram;
  const lark = config.lark;
  return {
    telegram: {
      configured: telegram !== undefined,
      ...(telegram?.allowChatIds !== undefined
        ? { allowChatIds: telegram.allowChatIds }
        : {}),
      ...(telegram?.allowUserIds !== undefined
        ? { allowUserIds: telegram.allowUserIds }
        : {}),
    },
    lark: {
      configured: lark !== undefined,
      ...(lark !== undefined ? { appIdTail: lark.appId.slice(-4) } : {}),
      ...(lark?.region !== undefined ? { region: lark.region } : {}),
      ...(lark?.allowChatIds !== undefined
        ? { allowChatIds: lark.allowChatIds }
        : {}),
      ...(lark?.allowUserIds !== undefined
        ? { allowUserIds: lark.allowUserIds }
        : {}),
    },
  };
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
export function parseChannelsConfig(input: unknown): ChannelsConfigWire {
  const issues: string[] = [];

  if (!isPlainObject(input)) {
    throw new ChannelsConfigError([
      "root must be a plain object with optional telegram/lark sections",
    ]);
  }
  checkUnknownKeys(input, ROOT_KEYS, "root", issues);

  let telegram: TelegramChannelConfig | undefined;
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

  let lark: LarkChannelConfig | undefined;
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
      const allowChatIds = allowList(
        rawLark,
        "allowChatIds",
        "lark",
        issues,
      );
      const allowUserIds = allowList(
        rawLark,
        "allowUserIds",
        "lark",
        issues,
      );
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
