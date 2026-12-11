/**
 * Shared shapes for deterministic model ranking (V1-08, 0004).
 *
 * The ranking is computed only from the local model registry scores
 * (0007): per-dimension benchmark values plus optional cost and
 * latency conditions. Online lookup and the final pick stay with the
 * Router; this module supplies the deterministic local ranking and
 * the reasons the Router publishes as events (0011).
 */

/** Task types with defined default dimension weights. */
export type ModelTaskType = "coding" | "math" | "reasoning" | "general";

/**
 * Optional cost and latency ceilings for ranking. A candidate that
 * lacks a value for a set filter, or whose value exceeds the ceiling,
 * is filtered out with a reason instead of being ranked.
 */
export interface RankingFilters {
  maxInputUsdPerMillionTokens?: number;
  maxOutputUsdPerMillionTokens?: number;
  maxPerRequestUsd?: number;
  maxTimeToFirstTokenMs?: number;
}

/** One ranked candidate. `score` is absent for unscored candidates. */
export interface RankingEntry {
  modelId: string;
  rank: number;
  score?: number;
  dimensionScores: Readonly<Record<string, number>>;
}

/** A candidate removed by the cost/latency filters, with its reasons. */
export interface FilteredOutEntry {
  modelId: string;
  reasons: readonly string[];
}

/** The full deterministic ranking for one task type. */
export interface RankingResult {
  taskType: string;
  weights: Readonly<Record<string, number>>;
  rankings: readonly RankingEntry[];
  filteredOut: readonly FilteredOutEntry[];
}
