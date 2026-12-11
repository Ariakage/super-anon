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

/**
 * One configured ACP harness: a launch command the resident service
 * spawns per ACP work item, plus how permission requests from it are
 * answered. `permission` defaults to `deny`; `allow` auto-approves
 * (the runner prefers least-privilege `allow_once`) and must be opted
 * into explicitly per harness.
 */
export interface AcpHarnessConfig {
  command: readonly string[];
  cwd?: string;
  permission?: "deny" | "allow";
}

/** User-level settings (`settings.json`), editable via the admin API/TUI. */
export interface AnonSettings {
  /** Model id the Router itself runs on. */
  routerModel?: string;
  /** Default reasoning effort for models without a per-model entry. */
  defaultEffort?: ReasoningEffort;
  /** Per-model reasoning-effort overrides, keyed by model id. */
  modelEfforts?: Readonly<Record<string, ReasoningEffort>>;
  /** Named ACP harnesses the Router can dispatch to, keyed by name. */
  acpHarnesses?: Readonly<Record<string, AcpHarnessConfig>>;
  watchdog?: {
    idleTimeoutMs?: number;
    maxRunMs?: number;
    intervalMs?: number;
  };
}
