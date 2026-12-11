/**
 * The user-level model registry (0004): per-model benchmark dimensions
 * together with cost and latency conditions. anon ships no scores; this
 * is the shape of the validated `models.json` file.
 */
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
}

export interface ModelRegistry {
  models: readonly ModelEntry[];
}
