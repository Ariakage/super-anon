import type { MemoryScope } from "../router/memory-hooks.ts";

/**
 * The canonical {@link MemoryScope} definition lives in
 * `src/runtime/router/memory-hooks.ts` (the Router must not import
 * this zone, and defining it there avoids a cycle). It is re-exported
 * here so store consumers have one import home for memory types.
 */
export type { MemoryScope };

/** One stored memory row, as returned by `list()`. */
export interface MemoryRecord {
  id: string;
  scopeKind: string;
  scopeId: string;
  sessionId?: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  updatedAt: string;
  lastAccessedAt?: string;
  accessCount: number;
}

/**
 * Outcome of a `record()` attempt. Refusals are values, not errors:
 * empty or secret-shaped content is skipped silently (the content
 * itself is never logged or echoed in an error).
 */
export type RecordResult =
  | { recorded: true; id: string }
  | { recorded: false; reason: "empty" | "secret-shaped" };

export interface MemoryStoreOptions {
  now?: () => Date;
}
