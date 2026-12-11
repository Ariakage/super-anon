import {
  REASONING_EFFORTS,
  type ModelEntry,
  type ModelRegistry,
  type ReasoningEffort,
} from "../../protocol/index.ts";

/**
 * Raised when a model registry fails validation. Carries every issue
 * found, so callers can show all problems at once instead of fixing
 * them one round-trip at a time.
 */
export class ModelRegistryError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      issues.length > 0
        ? `Invalid model registry: ${issues.join("; ")}`
        : "Invalid model registry",
    );
    this.name = "ModelRegistryError";
    this.issues = [...issues];
  }
}

const ENTRY_KEYS: ReadonlySet<string> = new Set([
  "id",
  "benchmarks",
  "cost",
  "latency",
  "tags",
  "effort",
]);

const COST_KEYS = [
  "inputUsdPerMillionTokens",
  "outputUsdPerMillionTokens",
  "perRequestUsd",
] as const;
const COST_KEY_SET: ReadonlySet<string> = new Set(COST_KEYS);

const LATENCY_KEYS = ["timeToFirstTokenMs", "outputTokensPerSecond"] as const;
const LATENCY_KEY_SET: ReadonlySet<string> = new Set(LATENCY_KEYS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Validate untrusted input (typically parsed `models.json`) as a model
 * registry. Collects all issues and throws a single
 * {@link ModelRegistryError} carrying them; returns the registry only
 * when the input is fully valid. Entry ids are stored trimmed.
 */
export function parseModelRegistry(input: unknown): ModelRegistry {
  const issues: string[] = [];

  if (!isPlainObject(input)) {
    throw new ModelRegistryError([
      'root must be a plain object with a "models" array',
    ]);
  }

  for (const key of Object.keys(input)) {
    if (key !== "models") {
      issues.push(`root has unknown key "${key}"`);
    }
  }

  if (!("models" in input)) {
    issues.push('root.models is required and must be an array');
    throw new ModelRegistryError(issues);
  }

  const rawModels: unknown = input["models"];
  if (!Array.isArray(rawModels)) {
    issues.push("root.models must be an array");
    throw new ModelRegistryError(issues);
  }

  const seenIds = new Map<string, number>();
  const models: ModelEntry[] = [];

  for (let index = 0; index < rawModels.length; index += 1) {
    const label = `models[${index}]`;
    const rawEntry: unknown = rawModels[index];

    if (!isPlainObject(rawEntry)) {
      issues.push(`${label} must be a plain object`);
      continue;
    }

    for (const key of Object.keys(rawEntry)) {
      if (!ENTRY_KEYS.has(key)) {
        issues.push(`${label} has unknown key "${key}"`);
      }
    }

    let id: string | undefined;
    if (!("id" in rawEntry)) {
      issues.push(`${label}.id is required`);
    } else if (typeof rawEntry["id"] !== "string") {
      issues.push(`${label}.id must be a non-empty string`);
    } else {
      const trimmed = rawEntry["id"].trim();
      if (trimmed.length === 0) {
        issues.push(`${label}.id must be a non-empty string`);
      } else {
        id = trimmed;
        const firstIndex = seenIds.get(trimmed);
        if (firstIndex !== undefined) {
          issues.push(
            `${label}.id duplicates models[${firstIndex}].id "${trimmed}"`,
          );
        } else {
          seenIds.set(trimmed, index);
        }
      }
    }

    let benchmarks: Record<string, number> | undefined;
    if ("benchmarks" in rawEntry) {
      const rawBenchmarks: unknown = rawEntry["benchmarks"];
      if (!isPlainObject(rawBenchmarks)) {
        issues.push(`${label}.benchmarks must be a plain object`);
      } else {
        benchmarks = {};
        for (const [name, value] of Object.entries(rawBenchmarks)) {
          const keyIsUsable = name.trim().length > 0;
          if (!keyIsUsable) {
            issues.push(`${label}.benchmarks has an empty key`);
          }
          if (!isNonNegativeFiniteNumber(value)) {
            issues.push(
              `${label}.benchmarks["${name}"] must be a finite number >= 0`,
            );
          } else if (keyIsUsable) {
            benchmarks[name] = value;
          }
        }
      }
    }

    let cost: ModelEntry["cost"];
    if ("cost" in rawEntry) {
      const rawCost: unknown = rawEntry["cost"];
      if (!isPlainObject(rawCost)) {
        issues.push(`${label}.cost must be a plain object`);
      } else {
        cost = {};
        for (const key of Object.keys(rawCost)) {
          if (!COST_KEY_SET.has(key)) {
            issues.push(`${label}.cost has unknown key "${key}"`);
          }
        }
        for (const key of COST_KEYS) {
          if (!(key in rawCost)) {
            continue;
          }
          const value: unknown = rawCost[key];
          if (!isNonNegativeFiniteNumber(value)) {
            issues.push(
              `${label}.cost.${key} must be a finite number >= 0`,
            );
          } else {
            switch (key) {
              case "inputUsdPerMillionTokens":
                cost.inputUsdPerMillionTokens = value;
                break;
              case "outputUsdPerMillionTokens":
                cost.outputUsdPerMillionTokens = value;
                break;
              case "perRequestUsd":
                cost.perRequestUsd = value;
                break;
            }
          }
        }
      }
    }

    let latency: ModelEntry["latency"];
    if ("latency" in rawEntry) {
      const rawLatency: unknown = rawEntry["latency"];
      if (!isPlainObject(rawLatency)) {
        issues.push(`${label}.latency must be a plain object`);
      } else {
        latency = {};
        for (const key of Object.keys(rawLatency)) {
          if (!LATENCY_KEY_SET.has(key)) {
            issues.push(`${label}.latency has unknown key "${key}"`);
          }
        }
        for (const key of LATENCY_KEYS) {
          if (!(key in rawLatency)) {
            continue;
          }
          const value: unknown = rawLatency[key];
          if (!isNonNegativeFiniteNumber(value)) {
            issues.push(
              `${label}.latency.${key} must be a finite number >= 0`,
            );
          } else {
            switch (key) {
              case "timeToFirstTokenMs":
                latency.timeToFirstTokenMs = value;
                break;
              case "outputTokensPerSecond":
                latency.outputTokensPerSecond = value;
                break;
            }
          }
        }
      }
    }

    let tags: string[] | undefined;
    if ("tags" in rawEntry) {
      const rawTags: unknown = rawEntry["tags"];
      if (!Array.isArray(rawTags)) {
        issues.push(`${label}.tags must be an array of strings`);
      } else {
        tags = [];
        const seenTags = new Set<string>();
        for (let tagIndex = 0; tagIndex < rawTags.length; tagIndex += 1) {
          const rawTag: unknown = rawTags[tagIndex];
          if (typeof rawTag !== "string" || rawTag.trim() === "") {
            issues.push(`${label}.tags[${tagIndex}] must be a non-empty string`);
            continue;
          }
          const tag = rawTag.trim();
          if (seenTags.has(tag)) {
            issues.push(`${label}.tags duplicates "${tag}"`);
            continue;
          }
          seenTags.add(tag);
          tags.push(tag);
        }
      }
    }

    let effort: ReasoningEffort | undefined;
    if ("effort" in rawEntry) {
      const rawEffort: unknown = rawEntry["effort"];
      if (
        typeof rawEffort !== "string" ||
        !(REASONING_EFFORTS as readonly string[]).includes(rawEffort)
      ) {
        issues.push(
          `${label}.effort must be one of: ${REASONING_EFFORTS.join(", ")}`,
        );
      } else {
        effort = rawEffort as ReasoningEffort;
      }
    }

    if (id !== undefined) {
      const entry: ModelEntry = { id };
      if (benchmarks !== undefined) {
        entry.benchmarks = benchmarks;
      }
      if (cost !== undefined) {
        entry.cost = cost;
      }
      if (latency !== undefined) {
        entry.latency = latency;
      }
      if (tags !== undefined) {
        entry.tags = tags;
      }
      if (effort !== undefined) {
        entry.effort = effort;
      }
      models.push(entry);
    }
  }

  if (issues.length > 0) {
    throw new ModelRegistryError(issues);
  }

  return { models };
}
