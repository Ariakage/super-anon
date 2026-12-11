/**
 * Model configuration wire types shared by the runtime, the local
 * service's admin API, and every frontend (0013): registry entries
 * (benchmarks, cost, latency, tags, default effort) and the user-level
 * settings that select the Router model and reasoning effort.
 */

/** Reasoning-effort levels accepted across provider protocols. */
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export interface ModelEntry {
  id: string;
  benchmarks?: Readonly<Record<string, number>>;
  cost?: {
    inputUsdPerMillionTokens?: number;
    outputUsdPerMillionTokens?: number;
    perRequestUsd?: number;
  };
  latency?: {
    timeToFirstTokenMs?: number;
    outputTokensPerSecond?: number;
  };
  /** Free-form labels (e.g. "fast", "coding", "local"). */
  tags?: readonly string[];
  /** Default reasoning effort for this model when a request sets none. */
  effort?: ReasoningEffort;
}

export interface ModelRegistry {
  models: readonly ModelEntry[];
}

/**
 * A memory scope reference carried on a send (server-internal routing
 * metadata, not model-visible). Kind/id are open strings on the wire;
 * the server validates them against the known scope kinds.
 */
export interface MemoryScopeRef {
  kind: string;
  id: string;
}

/** User-level settings (`settings.json`), editable via the admin API/TUI. */
export interface AnonSettings {
  /** Model id the Router itself runs on. */
  routerModel?: string;
  /** Default reasoning effort for models without a per-model entry. */
  defaultEffort?: ReasoningEffort;
  /** Per-model reasoning-effort overrides, keyed by model id. */
  modelEfforts?: Readonly<Record<string, ReasoningEffort>>;
  watchdog?: {
    idleTimeoutMs?: number;
    maxRunMs?: number;
    intervalMs?: number;
  };
}
