import type { ModelProtocol } from "../model-access/types.ts";
import type { EndpointConfig, ProviderConfig } from "./types.ts";

/**
 * Raised when a provider config fails validation. Carries every issue
 * found, so callers can show all problems at once instead of fixing
 * them one round-trip at a time. Issue messages never include API key
 * values.
 */
export class ProviderConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      issues.length > 0
        ? `Invalid provider config: ${issues.join("; ")}`
        : "Invalid provider config",
    );
    this.name = "ProviderConfigError";
    this.issues = [...issues];
  }
}

const ENTRY_KEYS: ReadonlySet<string> = new Set([
  "name",
  "baseUrl",
  "apiKey",
  "protocol",
  "models",
]);

const PROTOCOLS: readonly ModelProtocol[] = [
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
  "gemini",
];
const PROTOCOL_SET: ReadonlySet<string> = new Set(PROTOCOLS);

function isModelProtocol(value: string): value is ModelProtocol {
  return PROTOCOL_SET.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Validate untrusted input (typically parsed `endpoints.json`) as a
 * provider config. Collects all issues and throws a single
 * {@link ProviderConfigError} carrying them; returns the config only
 * when the input is fully valid. Names, base URLs, and model ids are
 * stored trimmed; the base URL is stored as given (trimmed) because
 * protocol adapters strip any trailing slash when joining paths.
 * API keys are stored as given and are never echoed in issues.
 */
export function parseProviderConfig(input: unknown): ProviderConfig {
  const issues: string[] = [];

  if (!isPlainObject(input)) {
    throw new ProviderConfigError([
      'root must be a plain object with an "endpoints" array',
    ]);
  }

  for (const key of Object.keys(input)) {
    if (key !== "endpoints") {
      issues.push(`root has unknown key "${key}"`);
    }
  }

  if (!("endpoints" in input)) {
    issues.push("root.endpoints is required and must be an array");
    throw new ProviderConfigError(issues);
  }

  const rawEndpoints: unknown = input["endpoints"];
  if (!Array.isArray(rawEndpoints)) {
    issues.push("root.endpoints must be an array");
    throw new ProviderConfigError(issues);
  }

  const seenNames = new Map<string, number>();
  const endpoints: EndpointConfig[] = [];

  for (let index = 0; index < rawEndpoints.length; index += 1) {
    const label = `endpoints[${index}]`;
    const rawEntry: unknown = rawEndpoints[index];

    if (!isPlainObject(rawEntry)) {
      issues.push(`${label} must be a plain object`);
      continue;
    }

    for (const key of Object.keys(rawEntry)) {
      if (!ENTRY_KEYS.has(key)) {
        issues.push(`${label} has unknown key "${key}"`);
      }
    }

    let name: string | undefined;
    if ("name" in rawEntry) {
      const rawName: unknown = rawEntry["name"];
      if (typeof rawName !== "string") {
        issues.push(`${label}.name must be a non-empty string`);
      } else {
        const trimmed = rawName.trim();
        if (trimmed.length === 0) {
          issues.push(`${label}.name must be a non-empty string`);
        } else {
          name = trimmed;
          const firstIndex = seenNames.get(trimmed);
          if (firstIndex !== undefined) {
            issues.push(
              `${label}.name duplicates endpoints[${firstIndex}].name "${trimmed}"`,
            );
          } else {
            seenNames.set(trimmed, index);
          }
        }
      }
    }

    let baseUrl: string | undefined;
    if (!("baseUrl" in rawEntry)) {
      issues.push(`${label}.baseUrl is required`);
    } else {
      const rawBaseUrl: unknown = rawEntry["baseUrl"];
      if (typeof rawBaseUrl !== "string") {
        issues.push(`${label}.baseUrl must be a non-empty string`);
      } else {
        const trimmed = rawBaseUrl.trim();
        if (trimmed.length === 0) {
          issues.push(`${label}.baseUrl must be a non-empty string`);
        } else {
          let parsed: URL | undefined;
          try {
            parsed = new URL(trimmed);
          } catch {
            parsed = undefined;
          }
          if (
            parsed === undefined ||
            (parsed.protocol !== "http:" && parsed.protocol !== "https:")
          ) {
            issues.push(
              `${label}.baseUrl must be a parseable http(s) URL`,
            );
          } else {
            baseUrl = trimmed;
          }
        }
      }
    }

    let apiKey: string | undefined;
    if (!("apiKey" in rawEntry)) {
      issues.push(`${label}.apiKey is required`);
    } else {
      const rawApiKey: unknown = rawEntry["apiKey"];
      if (typeof rawApiKey !== "string" || rawApiKey.trim().length === 0) {
        issues.push(`${label}.apiKey must be a non-empty string`);
      } else {
        apiKey = rawApiKey;
      }
    }

    let protocol: ModelProtocol | undefined;
    if (!("protocol" in rawEntry)) {
      issues.push(`${label}.protocol is required`);
    } else {
      const rawProtocol: unknown = rawEntry["protocol"];
      if (typeof rawProtocol !== "string" || !isModelProtocol(rawProtocol)) {
        issues.push(
          `${label}.protocol must be one of ${PROTOCOLS.map((value) => `"${value}"`).join(", ")}`,
        );
      } else {
        protocol = rawProtocol;
      }
    }

    let models: string[] | undefined;
    if (!("models" in rawEntry)) {
      issues.push(`${label}.models is required`);
    } else {
      const rawModels: unknown = rawEntry["models"];
      if (!Array.isArray(rawModels) || rawModels.length === 0) {
        issues.push(`${label}.models must be a non-empty array`);
      } else {
        models = [];
        const seenModels = new Map<string, number>();
        for (let modelIndex = 0; modelIndex < rawModels.length; modelIndex += 1) {
          const modelLabel = `${label}.models[${modelIndex}]`;
          const rawModel: unknown = rawModels[modelIndex];
          if (typeof rawModel !== "string") {
            issues.push(`${modelLabel} must be a non-empty string`);
            continue;
          }
          const trimmed = rawModel.trim();
          if (trimmed.length === 0) {
            issues.push(`${modelLabel} must be a non-empty string`);
            continue;
          }
          const firstIndex = seenModels.get(trimmed);
          if (firstIndex !== undefined) {
            issues.push(
              `${modelLabel} duplicates ${label}.models[${firstIndex}] "${trimmed}"`,
            );
            continue;
          }
          seenModels.set(trimmed, modelIndex);
          models.push(trimmed);
        }
      }
    }

    if (
      baseUrl !== undefined &&
      apiKey !== undefined &&
      protocol !== undefined &&
      models !== undefined
    ) {
      const endpoint: EndpointConfig =
        name !== undefined
          ? { name, baseUrl, apiKey, protocol, models }
          : { baseUrl, apiKey, protocol, models };
      endpoints.push(endpoint);
    }
  }

  if (issues.length > 0) {
    throw new ProviderConfigError(issues);
  }

  return { endpoints };
}
