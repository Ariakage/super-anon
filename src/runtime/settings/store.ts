import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  REASONING_EFFORTS,
  type AcpHarnessConfig,
  type AnonSettings,
  type ReasoningEffort,
} from "../../protocol/index.ts";

/**
 * User-level settings (`settings.json`): which model the Router runs on
 * and the reasoning-effort defaults. Read fresh by the composed runner
 * on every run when loaded from disk, so admin-API edits apply to the
 * next run without a restart.
 */
export class AnonSettingsError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      issues.length > 0
        ? `Invalid anon settings: ${issues.join("; ")}`
        : "Invalid anon settings",
    );
    this.name = "AnonSettingsError";
    this.issues = [...issues];
  }
}

const SETTING_KEYS: ReadonlySet<string> = new Set([
  "routerModel",
  "defaultEffort",
  "modelEfforts",
  "watchdog",
  "acpHarnesses",
]);

const ACP_HARNESS_KEYS: readonly string[] = ["command", "cwd", "permission"];
const ACP_HARNESS_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

const WATCHDOG_KEYS: readonly string[] = [
  "idleTimeoutMs",
  "maxRunMs",
  "intervalMs",
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isEffort(value: unknown): value is ReasoningEffort {
  return (
    typeof value === "string" &&
    (REASONING_EFFORTS as readonly string[]).includes(value)
  );
}

export function parseAnonSettings(input: unknown): AnonSettings {
  const issues: string[] = [];
  if (!isPlainObject(input)) {
    throw new AnonSettingsError(["root must be a plain object"]);
  }
  for (const key of Object.keys(input)) {
    if (!SETTING_KEYS.has(key)) {
      issues.push(`root has unknown key "${key}"`);
    }
  }
  const settings: {
    routerModel?: string;
    defaultEffort?: ReasoningEffort;
    modelEfforts?: Record<string, ReasoningEffort>;
    watchdog?: {
      idleTimeoutMs?: number;
      maxRunMs?: number;
      intervalMs?: number;
    };
    acpHarnesses?: Record<string, AcpHarnessConfig>;
  } = {};

  if ("routerModel" in input) {
    const value: unknown = input["routerModel"];
    if (typeof value !== "string" || value.trim() === "") {
      issues.push("routerModel must be a non-empty string");
    } else {
      settings.routerModel = value.trim();
    }
  }
  if ("defaultEffort" in input) {
    const value: unknown = input["defaultEffort"];
    if (!isEffort(value)) {
      issues.push(`defaultEffort must be one of: ${REASONING_EFFORTS.join(", ")}`);
    } else {
      settings.defaultEffort = value;
    }
  }
  if ("modelEfforts" in input) {
    const raw: unknown = input["modelEfforts"];
    if (!isPlainObject(raw)) {
      issues.push("modelEfforts must be a plain object");
    } else {
      const efforts: Record<string, ReasoningEffort> = {};
      for (const [modelId, value] of Object.entries(raw)) {
        if (modelId.trim() === "") {
          issues.push("modelEfforts has an empty model id key");
          continue;
        }
        if (!isEffort(value)) {
          issues.push(
            `modelEfforts["${modelId}"] must be one of: ${REASONING_EFFORTS.join(", ")}`,
          );
          continue;
        }
        efforts[modelId] = value;
      }
      settings.modelEfforts = efforts;
    }
  }
  if ("watchdog" in input) {
    const raw: unknown = input["watchdog"];
    if (!isPlainObject(raw)) {
      issues.push("watchdog must be a plain object");
    } else {
      const watchdog: {
        idleTimeoutMs?: number;
        maxRunMs?: number;
        intervalMs?: number;
      } = {};
      for (const key of Object.keys(raw)) {
        if (!WATCHDOG_KEYS.includes(key)) {
          issues.push(`watchdog has unknown key "${key}"`);
        }
      }
      for (const key of WATCHDOG_KEYS) {
        if (!(key in raw)) {
          continue;
        }
        const value: unknown = raw[key];
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          issues.push(`watchdog.${key} must be a finite number > 0`);
        } else if (key === "idleTimeoutMs") {
          watchdog.idleTimeoutMs = value;
        } else if (key === "maxRunMs") {
          watchdog.maxRunMs = value;
        } else {
          watchdog.intervalMs = value;
        }
      }
      settings.watchdog = watchdog;
    }
  }
  if ("acpHarnesses" in input) {
    const raw: unknown = input["acpHarnesses"];
    if (!isPlainObject(raw)) {
      issues.push("acpHarnesses must be a plain object");
    } else {
      const harnesses: Record<string, AcpHarnessConfig> = {};
      for (const [name, rawConfig] of Object.entries(raw)) {
        const label = `acpHarnesses["${name}"]`;
        if (!ACP_HARNESS_NAME_PATTERN.test(name)) {
          issues.push(`${label} name must match ${ACP_HARNESS_NAME_PATTERN.source}`);
          continue;
        }
        if (!isPlainObject(rawConfig)) {
          issues.push(`${label} must be a plain object`);
          continue;
        }
        for (const key of Object.keys(rawConfig)) {
          if (!ACP_HARNESS_KEYS.includes(key)) {
            issues.push(`${label} has unknown key "${key}"`);
          }
        }
        const rawCommand: unknown = rawConfig["command"];
        let command: string[] | undefined;
        if (
          !Array.isArray(rawCommand) ||
          rawCommand.length === 0 ||
          rawCommand.some((part) => typeof part !== "string" || part.trim() === "")
        ) {
          issues.push(`${label}.command must be a non-empty array of non-empty strings`);
        } else {
          command = rawCommand.map((part) => part);
        }
        let cwd: string | undefined;
        if ("cwd" in rawConfig) {
          const rawCwd: unknown = rawConfig["cwd"];
          if (typeof rawCwd !== "string" || rawCwd.trim() === "") {
            issues.push(`${label}.cwd must be a non-empty string`);
          } else {
            cwd = rawCwd;
          }
        }
        let permission: "deny" | "allow" | undefined;
        if ("permission" in rawConfig) {
          const rawPermission: unknown = rawConfig["permission"];
          if (rawPermission !== "deny" && rawPermission !== "allow") {
            issues.push(`${label}.permission must be "deny" or "allow"`);
          } else {
            permission = rawPermission;
          }
        }
        if (command !== undefined) {
          harnesses[name] = {
            command,
            ...(cwd !== undefined ? { cwd } : {}),
            ...(permission !== undefined ? { permission } : {}),
          };
        }
      }
      settings.acpHarnesses = harnesses;
    }
  }

  if (issues.length > 0) {
    throw new AnonSettingsError(issues);
  }
  return settings;
}

/** `$XDG_CONFIG_HOME/anon/settings.json`, else `~/.config/anon/settings.json`. */
export function defaultAnonSettingsPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const configHome =
    xdg !== undefined && xdg.trim().length > 0 ? xdg : join(home, ".config");
  return join(configHome, "anon", "settings.json");
}

export interface LoadAnonSettingsOptions {
  path?: string;
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
}

/** Load settings from disk; a missing file yields defaults (`{}`). */
export async function loadAnonSettings(
  options: LoadAnonSettingsOptions = {},
): Promise<AnonSettings> {
  const path =
    options.path ??
    defaultAnonSettingsPath(options.env ?? process.env, options.home ?? homedir());
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return {};
    }
    throw new AnonSettingsError([
      `could not read settings at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AnonSettingsError([
      `invalid JSON in settings at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  try {
    return parseAnonSettings(parsed);
  } catch (error) {
    if (error instanceof AnonSettingsError) {
      throw new AnonSettingsError([`invalid settings at ${path}`, ...error.issues]);
    }
    throw error;
  }
}

/** Validate then atomically write settings (0600, same-directory tmp + rename). */
export async function saveAnonSettings(
  path: string,
  settings: AnonSettings,
): Promise<AnonSettings> {
  const validated = parseAnonSettings(settings);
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
