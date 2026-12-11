/**
 * The user-level model registry types (0004). The canonical
 * definitions live in `src/protocol/models.ts` so the admin API, the
 * client, and the TUI share one shape; this module re-exports them.
 */
export type { ModelEntry, ModelRegistry, ReasoningEffort } from "../../protocol/index.ts";
export { REASONING_EFFORTS } from "../../protocol/index.ts";
