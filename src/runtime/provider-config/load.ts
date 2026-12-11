import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelEndpoint } from "../model-access/types.ts";
import type { ProviderConfig, ReachableModel } from "./types.ts";
import { ProviderConfigError, parseProviderConfig } from "./validate.ts";

export interface LoadProviderConfigOptions {
  /** Explicit config path; overrides the XDG/home default. */
  path?: string;
  /** Environment used for the default path; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Home directory for the default path; defaults to `os.homedir()`. */
  home?: string;
}

/**
 * The default provider config path: `$XDG_CONFIG_HOME/anon/endpoints.json`
 * when `XDG_CONFIG_HOME` is non-empty, otherwise
 * `~/.config/anon/endpoints.json`.
 */
export function providerConfigPath(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const configHome =
    xdg !== undefined && xdg.trim().length > 0
      ? xdg
      : join(home, ".config");
  return join(configHome, "anon", "endpoints.json");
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
 * Load and validate the provider config. A missing file yields an
 * empty config (no direct endpoints configured); an unreadable file
 * or invalid JSON throws a {@link ProviderConfigError} naming the
 * path, and schema-invalid content propagates the parse issues.
 * API key values are never included in error messages.
 */
export async function loadProviderConfig(
  options: LoadProviderConfigOptions = {},
): Promise<ProviderConfig> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const path = options.path ?? providerConfigPath(env, home);

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { endpoints: [] };
    }
    throw new ProviderConfigError([
      `could not read provider config at ${path}: ${errorDetail(error)}`,
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Deliberately omit the raw parse detail: it must never be able
    // to echo file contents such as API keys.
    throw new ProviderConfigError([
      `invalid JSON in provider config at ${path}`,
    ]);
  }

  return parseProviderConfig(parsed);
}

/** Project a config onto the endpoints the model access layer consumes. */
export function providerConfigToModelEndpoints(config: ProviderConfig): ModelEndpoint[] {
  return config.endpoints.map((endpoint) => ({
    baseUrl: endpoint.baseUrl,
    apiKey: endpoint.apiKey,
    protocol: endpoint.protocol,
  }));
}

/**
 * Flatten a config into model-and-endpoint pairs, in config order:
 * endpoints in order, and within each endpoint its models in order.
 */
export function listReachableModels(config: ProviderConfig): ReachableModel[] {
  const reachable: ReachableModel[] = [];
  for (const endpointConfig of config.endpoints) {
    const endpoint: ModelEndpoint = {
      baseUrl: endpointConfig.baseUrl,
      apiKey: endpointConfig.apiKey,
      protocol: endpointConfig.protocol,
    };
    for (const model of endpointConfig.models) {
      reachable.push(
        endpointConfig.name !== undefined
          ? { model, endpoint, endpointName: endpointConfig.name }
          : { model, endpoint },
      );
    }
  }
  return reachable;
}
