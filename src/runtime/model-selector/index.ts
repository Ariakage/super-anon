/**
 * Deterministic model selection (V1-08, 0004): local-score ranking
 * with cost/latency filters, the Router-facing picker, and the
 * `model-selector` MCP server.
 */
export type {
  FilteredOutEntry,
  ModelTaskType,
  RankingEntry,
  RankingFilters,
  RankingResult,
} from "./types.ts";
export {
  TASK_WEIGHTS,
  buildCandidates,
  reachableModelIdsFromSources,
  rankModels,
  toRankingEntries,
} from "./ranking.ts";
export { createModelSelectorPicker } from "./selector.ts";
export type {
  ModelSelectorPicker,
  ModelSelectorPickerDeps,
  ModelSelectorPick,
} from "./selector.ts";
export {
  MODEL_SELECTOR_TOOL,
  createModelSelectorMcpServer,
  createModelSelectorRanking,
} from "./mcp-server.ts";
export type {
  ModelSelectorMcpServer,
  ModelSelectorMcpServerDeps,
  ModelSelectorRankingFn,
} from "./mcp-server.ts";
