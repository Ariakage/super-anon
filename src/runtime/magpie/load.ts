import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelEndpoint, ModelProtocol } from "../model-access/types.ts";
import type { MagpieConfig, MagpieModel } from "./types.ts";

/**
 * Raised when a Magpie config fails validation. Carries every issue found.
 * Issues never echo API key values, so they are safe to log or surface.
 */
export class MagpieConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      issues.length > 0
        ? `Invalid Magpie config: ${issues.join("; ")}`
        : "Invalid Magpie config",
    );
    this.name = "MagpieConfigError";
    this.issues = [...issues];
  }
}

export interface LoadMagpieConfigOptions {
  /** Explicit config path; overrides the XDG/home default. */
  path?: string;
  /** Environment used for the default path; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Home directory for the default path; defaults to `os.homedir()`. */
  home?: string;
}

/**
 * The primary Magpie config path: `$XDG_CONFIG_HOME/anon/magpie.json` when
 * `XDG_CONFIG_HOME` is non-empty, otherwise `~/.config/anon/magpie.json`
 * (the canonical path in 0003).
 */
export function magpieConfigPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const configHome =
    xdg !== undefined && xdg.trim().length > 0
      ? xdg
      : join(home, ".config");
  return join(configHome, "anon", "magpie.json");
}

/**
 * Candidate Magpie config paths in priority order: the XDG path first, then
 * the canonical `~/.config/anon/magpie.json` as a fallback (deduplicated).
 *
 * The fallback exists because the Magpie plugin writes the canonical path
 * (its moejs module cannot read the environment to conditionalize the
 * path), while an XDG-configured deployment may place the file under
 * `$XDG_CONFIG_HOME`. Reading tries candidates in order and uses the first
 * file that exists.
 */
export function magpieConfigPaths(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string[] {
  const primary = magpieConfigPath(env, home);
  const fallback = join(home, ".config", "anon", "magpie.json");
  return primary === fallback ? [primary] : [primary, fallback];
}

const MODEL_PROTOCOLS: readonly ModelProtocol[] = [
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
  "gemini",
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The value of the first key present in `input`, or `undefined` when none of
 * the keys is present. Presence (not validity) selects the key, so an
 * explicitly present but invalid value is reported rather than silently
 * falling through to an alias.
 */
function firstPresent(
  input: Record<string, unknown>,
  keys: readonly string[],
): { key: string; value: unknown } | undefined {
  for (const key of keys) {
    if (key in input) {
      return { key, value: input[key] };
    }
  }
  return undefined;
}

function readNonEmptyString(
  input: Record<string, unknown>,
  keys: readonly string[],
  label: string,
  issues: string[],
): string | undefined {
  const found = firstPresent(input, keys);
  if (found === undefined) {
    issues.push(`${label} is required`);
    return undefined;
  }
  if (typeof found.value !== "string" || found.value.trim().length === 0) {
    // Never include the value itself: for apiKey it may be a secret.
    issues.push(`${label} must be a non-empty string`);
    return undefined;
  }
  return found.value.trim();
}

/**
 * Parse untrusted `magpie.json` content into a {@link MagpieConfig}.
 *
 * The exact shape Magpie writes is an open question in 0003, so this reader
 * is deliberately tolerant: unknown top-level (and per-model) keys are
 * ignored for forward compatibility, and aliases are accepted — `baseUrl`
 * from the first present of `baseUrl` | `gatewayUrl` | `gateway_url` |
 * `url`, `apiKey` from the first present of `apiKey` | `key` | `token`, and
 * each model's id from the first present of `id` | `name` | `model`. A model
 * entry may be a non-empty string or a plain object with an optional
 * `protocol`, which must be a valid {@link ModelProtocol} when present.
 * Missing or invalid required fields and duplicate model ids are collected
 * and thrown as one {@link MagpieConfigError}; error text never contains
 * API key values.
 */
export function parseMagpieConfig(input: unknown): MagpieConfig {
  const issues: string[] = [];

  if (!isPlainObject(input)) {
    throw new MagpieConfigError(["root must be a plain object"]);
  }

  const baseUrl = readNonEmptyString(
    input,
    ["baseUrl", "gatewayUrl", "gateway_url", "url"],
    "root.baseUrl",
    issues,
  );
  const apiKey = readNonEmptyString(
    input,
    ["apiKey", "key", "token"],
    "root.apiKey",
    issues,
  );

  const models: MagpieModel[] = [];
  if (!("models" in input)) {
    issues.push("root.models is required");
  } else if (!Array.isArray(input["models"])) {
    issues.push("root.models must be an array");
  } else {
    const rawModels: readonly unknown[] = input["models"];
    const seenIds = new Map<string, number>();

    for (let index = 0; index < rawModels.length; index += 1) {
      const label = `models[${index}]`;
      const rawEntry: unknown = rawModels[index];

      let id: string | undefined;
      let protocol: ModelProtocol | undefined;

      if (typeof rawEntry === "string") {
        if (rawEntry.trim().length === 0) {
          issues.push(`${label} must be a non-empty string`);
        } else {
          id = rawEntry.trim();
        }
      } else if (isPlainObject(rawEntry)) {
        id = readNonEmptyString(
          rawEntry,
          ["id", "name", "model"],
          `${label}.id`,
          issues,
        );
        if ("protocol" in rawEntry && rawEntry["protocol"] !== undefined) {
          const rawProtocol: unknown = rawEntry["protocol"];
          if (
            typeof rawProtocol === "string" &&
            (MODEL_PROTOCOLS as readonly string[]).includes(rawProtocol)
          ) {
            protocol = rawProtocol as ModelProtocol;
          } else {
            issues.push(
              `${label}.protocol must be one of: ${MODEL_PROTOCOLS.join(", ")}`,
            );
          }
        }
      } else {
        issues.push(
          `${label} must be a non-empty string or a plain object`,
        );
        continue;
      }

      if (id !== undefined) {
        const firstIndex = seenIds.get(id);
        if (firstIndex !== undefined) {
          issues.push(
            `${label}.id duplicates models[${firstIndex}].id "${id}"`,
          );
        } else {
          seenIds.set(id, index);
        }
        const model: MagpieModel = { id };
        if (protocol !== undefined) {
          model.protocol = protocol;
        }
        models.push(model);
      }
    }
  }

  if (issues.length > 0) {
    throw new MagpieConfigError(issues);
  }

  // Both values are defined here: every path that leaves them undefined
  // also pushed an issue above.
  return { baseUrl: baseUrl ?? "", apiKey: apiKey ?? "", models };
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

async function loadFromPath(path: string): Promise<MagpieConfig | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw new MagpieConfigError([
      `could not read Magpie config at ${path}: ${errorDetail(error)}`,
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new MagpieConfigError([
      `invalid JSON in Magpie config at ${path}: ${errorDetail(error)}`,
    ]);
  }

  try {
    return parseMagpieConfig(parsed);
  } catch (error) {
    if (error instanceof MagpieConfigError) {
      throw new MagpieConfigError([
        `invalid Magpie config at ${path}`,
        ...error.issues,
      ]);
    }
    throw error;
  }
}

/**
 * Load and validate `magpie.json`. With no explicit path, candidates from
 * {@link magpieConfigPaths} are tried in order (XDG path first, then the
 * canonical `~/.config` fallback) and the first existing file wins; an
 * existing but invalid file throws instead of falling through. No file at
 * any candidate means anon is not connected to Magpie and yields `null`;
 * unreadable files and invalid JSON throw a {@link MagpieConfigError}
 * naming the path.
 */
export async function loadMagpieConfig(
  options: LoadMagpieConfigOptions = {},
): Promise<MagpieConfig | null> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const paths =
    options.path !== undefined
      ? [options.path]
      : magpieConfigPaths(env, home);
  for (const path of paths) {
    const config = await loadFromPath(path);
    if (config !== undefined) {
      return config;
    }
  }
  return null;
}

/**
 * Map a Magpie config to generic model endpoints (0009): one endpoint per
 * model, carrying the gateway base URL and anon's dedicated key.
 *
 * A model's protocol is `model.protocol` when the file states one, else
 * `protocolFor?.(model)`. Models with no resolvable protocol are skipped:
 * how gateway models map to protocols is still open (0009), and guessing
 * would send requests in the wrong API shape. Callers that know the
 * mapping supply `protocolFor`.
 */
export function magpieConfigToModelEndpoints(
  config: MagpieConfig | null,
  protocolFor?: (model: MagpieModel) => ModelProtocol | undefined,
): ModelEndpoint[] {
  if (config === null) {
    return [];
  }
  const endpoints: ModelEndpoint[] = [];
  for (const model of config.models) {
    const protocol = model.protocol ?? protocolFor?.(model);
    if (protocol === undefined) {
      continue;
    }
    endpoints.push({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      protocol,
    });
  }
  return endpoints;
}
