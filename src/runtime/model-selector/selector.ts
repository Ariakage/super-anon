import type { ModelRankingEntry } from "../../protocol/events.ts";
import type { ModelEntry } from "../model-registry/index.ts";
import { rankModels, toRankingEntries } from "./ranking.ts";
import type { FilteredOutEntry, RankingFilters } from "./types.ts";

/**
 * Dependencies for {@link createModelSelectorPicker}: how to obtain
 * the reachable candidates (merged registry entries, see
 * `buildCandidates`) at pick time, plus optional weight and filter
 * overrides applied to every pick.
 */
export interface ModelSelectorPickerDeps {
  candidates: () =>
    | Promise<readonly ModelEntry[]>
    | readonly ModelEntry[];
  weights?: Readonly<Record<string, number>>;
  filters?: RankingFilters;
}

/** One deterministic pick, structurally the consumer's picker contract. */
export interface ModelSelectorPick {
  modelId: string;
  reasons: readonly string[];
  ranking: ModelRankingEntry[];
  score?: number;
  taskType: string;
  filteredOut: FilteredOutEntry[];
}

/** Picks a model for a work item by ranking the reachable candidates. */
export type ModelSelectorPicker = (request: {
  taskType: string;
  title: string;
  workItemId: string;
}) => Promise<ModelSelectorPick>;

/**
 * Create the picker the Router uses with local scores alone (the
 * fallback when online lookup is unavailable, 0004). The pick is the
 * top-ranked candidate for `request.taskType`; `reasons` are pinned
 * deterministic strings describing the rank, the composite score
 * (or its absence), and any filter removals. Publishing the ranking,
 * pick, and reasons as events is the Router/dispatch integration's
 * job, not this selector's.
 *
 * @throws {Error} `model-selector: no reachable models to pick from`
 *   when there are no candidates, or every candidate was filtered
 *   out by the configured cost/latency limits.
 */
export function createModelSelectorPicker(
  deps: ModelSelectorPickerDeps,
): ModelSelectorPicker {
  return async (request) => {
    const candidates = await deps.candidates();
    if (candidates.length === 0) {
      throw new Error("model-selector: no reachable models to pick from");
    }
    const result = rankModels(candidates, request.taskType, {
      ...(deps.weights !== undefined ? { weights: deps.weights } : {}),
      ...(deps.filters !== undefined ? { filters: deps.filters } : {}),
    });
    const pick = result.rankings[0];
    if (pick === undefined) {
      throw new Error("model-selector: no reachable models to pick from");
    }
    const reasons: string[] = [
      `ranked #1 of ${result.rankings.length} reachable models for "${request.taskType}"`,
      pick.score !== undefined
        ? `composite score ${pick.score}`
        : "no local scores; first reachable model",
    ];
    if (result.filteredOut.length > 0) {
      reasons.push(
        `${result.filteredOut.length} model(s) filtered out by cost/latency limits`,
      );
    }
    return {
      modelId: pick.modelId,
      reasons,
      ranking: toRankingEntries(result),
      ...(pick.score !== undefined ? { score: pick.score } : {}),
      taskType: request.taskType,
      filteredOut: [...result.filteredOut],
    };
  };
}
