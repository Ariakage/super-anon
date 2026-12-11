/**
 * Memory hooks for the Router loop (V1-12): the points where a future
 * long-term memory implementation plugs in. V1 defines the hooks only;
 * the default is a no-op and no memory is stored.
 */

export interface MemoryHookContext {
  sessionId: string;
  turn: number;
}

export interface MemoryHookEntry {
  sessionId: string;
  role: "user" | "assistant";
  content: string;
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
