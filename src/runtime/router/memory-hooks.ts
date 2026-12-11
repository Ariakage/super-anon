/**
 * Memory hooks for the Router loop (V1-12): the points where a
 * long-term memory implementation plugs in. V1 defined the hooks only
 * (the default is a no-op); V2-03 adds the scoped SQLite store behind
 * them. The scope is optional so existing callers without a memory
 * scope keep working and default to the `local` scope in the store.
 */

/**
 * The isolation scope a memory belongs to. This is the canonical
 * definition: the memory store (`src/runtime/memory/`) re-exports it
 * for its own consumers, and the Router threads it from the run
 * input into the hooks.
 */
export interface MemoryScope {
  /**
   * Tier semantics: `chat` is isolated to one group/topic; `user` is one
   * person's DM scope (also mirrored into `shared` by the store hooks);
   * `shared` is the cross-session/cross-channel tier every recall
   * searches; `local` is this device's surfaces; `session` is a single
   * conversation. Recall order: given scope, then `shared`, then `local`.
   */
  kind: "local" | "chat" | "user" | "session" | "shared";
  id: string;
}

export interface MemoryHookContext {
  sessionId: string;
  turn: number;
  scope?: MemoryScope;
}

export interface MemoryHookEntry {
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  scope?: MemoryScope;
}

export interface MemoryHooks {
  recall?(
    query: string,
    context: MemoryHookContext,
  ): Promise<readonly string[]> | readonly string[];
  record?(entry: MemoryHookEntry): Promise<void> | void;
}

/** The no-op hooks used when no memory implementation is configured. */
export function createNoopMemoryHooks(): MemoryHooks {
  return {};
}
