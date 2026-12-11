import type { ModelRankingEntry } from "../../protocol/events.ts";
import type { MagpieConfig } from "../magpie/types.ts";
import type { ModelEntry, ModelRegistry } from "../model-registry/index.ts";
import type { ProviderConfig } from "../provider-config/types.ts";
import { listReachableModels } from "../provider-config/load.ts";
import type {
  FilteredOutEntry,
  ModelTaskType,
  RankingEntry,
  RankingFilters,
  RankingResult,
} from "./types.ts";

/**
 * Default benchmark-dimension weights per task type (0004 open
 * question, pinned for V1-08). `general` is intentionally empty: it
 * means equal weight 1 over the union of benchmark keys observed
 * across the (unfiltered) candidates. Unknown task types fall back
 * to the same general rule, because the Router passes free-form
 * task-type strings.
 */
export const TASK_WEIGHTS: Readonly<
  Record<ModelTaskType, Readonly<Record<string, number>>>
> = {
  coding: { coding: 0.4, "swe-bench": 0.4, reasoning: 0.2 },
  math: { math: 0.6, reasoning: 0.4 },
  reasoning: { reasoning: 0.7, math: 0.3 },
  general: {},
};

function isKnownTaskType(taskType: string): taskType is ModelTaskType {
  return Object.prototype.hasOwnProperty.call(TASK_WEIGHTS, taskType);
}

/**
 * Merge reachable model ids with registry entries: ids are deduped
 * preserving first-occurrence order, each id maps to its registry
 * entry when present, and otherwise to a bare `{ id }` entry (a
 * reachable model with no local scores, which ranks unscored).
 */
export function buildCandidates(
  reachableModelIds: readonly string[],
  registry: ModelRegistry,
): ModelEntry[] {
  const byId = new Map<string, ModelEntry>();
  for (const entry of registry.models) {
    if (!byId.has(entry.id)) {
      byId.set(entry.id, entry);
    }
  }
  const seen = new Set<string>();
  const candidates: ModelEntry[] = [];
  for (const id of reachableModelIds) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    candidates.push(byId.get(id) ?? { id });
  }
  return candidates;
}

/**
 * Collect reachable model ids from both access sources (0009),
 * provider-configured endpoints first (in config order), then the
 * Magpie catalog, deduped preserving order. Either source may be
 * absent or null.
 */
export function reachableModelIdsFromSources(sources: {
  providerConfig?: ProviderConfig | null;
  magpieConfig?: MagpieConfig | null;
}): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  const add = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  };
  if (sources.providerConfig !== undefined && sources.providerConfig !== null) {
    for (const reachable of listReachableModels(sources.providerConfig)) {
      add(reachable.model);
    }
  }
  if (sources.magpieConfig !== undefined && sources.magpieConfig !== null) {
    for (const model of sources.magpieConfig.models) {
      add(model.id);
    }
  }
  return ids;
}

function checkFilter(
  reasons: string[],
  actual: number | undefined,
  max: number | undefined,
  label: string,
  missingReason: string,
): void {
  if (max === undefined) {
    return;
  }
  if (actual === undefined || Number.isNaN(actual)) {
    reasons.push(missingReason);
  } else if (actual > max) {
    reasons.push(`${label} ${actual} exceeds max ${max}`);
  }
}

function filterReasons(
  candidate: ModelEntry,
  filters: RankingFilters | undefined,
): string[] {
  if (filters === undefined) {
    return [];
  }
  const reasons: string[] = [];
  checkFilter(
    reasons,
    candidate.cost?.inputUsdPerMillionTokens,
    filters.maxInputUsdPerMillionTokens,
    "inputUsdPerMillionTokens",
    "missing cost.inputUsdPerMillionTokens",
  );
  checkFilter(
    reasons,
    candidate.cost?.outputUsdPerMillionTokens,
    filters.maxOutputUsdPerMillionTokens,
    "outputUsdPerMillionTokens",
    "missing cost.outputUsdPerMillionTokens",
  );
  checkFilter(
    reasons,
    candidate.cost?.perRequestUsd,
    filters.maxPerRequestUsd,
    "perRequestUsd",
    "missing cost.perRequestUsd",
  );
  checkFilter(
    reasons,
    candidate.latency?.timeToFirstTokenMs,
    filters.maxTimeToFirstTokenMs,
    "timeToFirstTokenMs",
    "missing latency.timeToFirstTokenMs",
  );
  return reasons;
}

function weightsMap(
  weights: Readonly<Record<string, number>>,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const [key, value] of Object.entries(weights)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      map.set(key, value);
    }
  }
  return map;
}

/** Equal weight 1 over every benchmark key observed in `candidates`, in discovery order. */
function generalWeights(candidates: readonly ModelEntry[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const candidate of candidates) {
    if (candidate.benchmarks === undefined) {
      continue;
    }
    for (const key of Object.keys(candidate.benchmarks)) {
      if (!map.has(key)) {
        map.set(key, 1);
      }
    }
  }
  return map;
}

interface ScoredCandidate {
  candidate: ModelEntry;
  index: number;
  score?: number;
  dimensionScores: Readonly<Record<string, number>>;
}

function scoreCandidate(
  candidate: ModelEntry,
  index: number,
  weights: ReadonlyMap<string, number>,
): ScoredCandidate {
  const benchmarks = candidate.benchmarks ?? {};
  const dimensionScores = new Map<string, number>();
  let weightedSum = 0;
  let weightSum = 0;
  for (const [dimension, weight] of weights) {
    if (!Object.prototype.hasOwnProperty.call(benchmarks, dimension)) {
      continue;
    }
    const value: unknown = benchmarks[dimension];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      continue;
    }
    dimensionScores.set(dimension, value);
    weightedSum += weight * value;
    weightSum += weight;
  }
  if (dimensionScores.size === 0 || weightSum === 0) {
    return { candidate, index, dimensionScores: {} };
  }
  const score = weightedSum / weightSum;
  if (!Number.isFinite(score)) {
    return { candidate, index, dimensionScores: {} };
  }
  return {
    candidate,
    index,
    score,
    dimensionScores: Object.fromEntries(dimensionScores),
  };
}

/**
 * Rank `candidates` deterministically for `taskType`.
 *
 * Effective weights are `options.weights` when given, else the
 * defined {@link TASK_WEIGHTS} for a known task type, else the
 * general rule (equal weight 1 over the union of benchmark keys
 * observed across the unfiltered candidates) — unknown task types
 * therefore fall back to general. Filters run first: a candidate
 * missing a filtered value, or exceeding a set ceiling, lands in
 * `filteredOut` with stable reasons and is not ranked.
 *
 * A candidate's composite score is the weighted average over its
 * present dimensions only (`Σ weight×value / Σ present weights`), so
 * a missing dimension renormalizes instead of scoring as zero.
 * Candidates with no present dimension are unscored. Ordering is
 * scored first by score descending with ties by modelId ascending,
 * then unscored candidates in input order; `rank` is the sequential
 * 1-based position across the combined list. Pure: inputs are never
 * mutated and the same input always yields the same output.
 */
export function rankModels(
  candidates: readonly ModelEntry[],
  taskType: string,
  options?: {
    weights?: Readonly<Record<string, number>>;
    filters?: RankingFilters;
  },
): RankingResult {
  const filteredOut: FilteredOutEntry[] = [];
  const unfiltered: { candidate: ModelEntry; index: number }[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (candidate === undefined) {
      continue;
    }
    const reasons = filterReasons(candidate, options?.filters);
    if (reasons.length > 0) {
      filteredOut.push({ modelId: candidate.id, reasons });
    } else {
      unfiltered.push({ candidate, index });
    }
  }

  let weights: Map<string, number>;
  if (options?.weights !== undefined) {
    weights = weightsMap(options.weights);
  } else if (isKnownTaskType(taskType) && Object.keys(TASK_WEIGHTS[taskType]).length > 0) {
    weights = weightsMap(TASK_WEIGHTS[taskType]);
  } else {
    weights = generalWeights(unfiltered.map((entry) => entry.candidate));
  }

  const scored: ScoredCandidate[] = [];
  const unscored: ScoredCandidate[] = [];
  for (const { candidate, index } of unfiltered) {
    const result = scoreCandidate(candidate, index, weights);
    if (result.score !== undefined) {
      scored.push(result);
    } else {
      unscored.push(result);
    }
  }
  scored.sort((a, b) => {
    const scoreA = a.score ?? 0;
    const scoreB = b.score ?? 0;
    if (scoreB !== scoreA) {
      return scoreB - scoreA;
    }
    if (a.candidate.id < b.candidate.id) {
      return -1;
    }
    if (a.candidate.id > b.candidate.id) {
      return 1;
    }
    return 0;
  });

  const combined = [...scored, ...unscored];
  const rankings: RankingEntry[] = combined.map((entry, position) => ({
    modelId: entry.candidate.id,
    rank: position + 1,
    ...(entry.score !== undefined ? { score: entry.score } : {}),
    dimensionScores: entry.dimensionScores,
  }));

  return {
    taskType,
    weights: Object.fromEntries(weights),
    rankings,
    filteredOut,
  };
}

/** Project a ranking onto the protocol shape (0011), omitting absent scores. */
export function toRankingEntries(result: RankingResult): ModelRankingEntry[] {
  return result.rankings.map((entry) => ({
    modelId: entry.modelId,
    rank: entry.rank,
    ...(entry.score !== undefined ? { score: entry.score } : {}),
  }));
}
