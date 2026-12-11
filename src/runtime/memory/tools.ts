import type { MemoryScope } from "../router/memory-hooks.ts";
import type { ToolDefinition, ToolHandler } from "../tools/index.ts";
import type { MemoryStore } from "./store.ts";

/**
 * Model-facing memory tools (V2-03 additions): the model can query
 * long-term memory on demand with `memory_search` and explicitly store
 * a fact with `memory_remember`. Both are bound to the store and to the
 * scope of the run that registered them — the model cannot reach other
 * scopes (chat memory stays in its chat; `local` remains the fallback
 * recall tier). Results are Markdown, the format models read best.
 */
export interface MemoryToolDeps {
  store: MemoryStore;
  scope?: MemoryScope;
  sessionId?: string;
}

export interface MemoryToolRegistration {
  definition: ToolDefinition;
  handler: ToolHandler;
}

const SEARCH_DEFINITION: ToolDefinition = {
  name: "memory_search",
  description:
    "Search long-term memory (facts from earlier conversations) and return matching entries as Markdown. Use before answering questions about the user, prior work, or preferences.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "What to look for, in keywords" },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

const REMEMBER_DEFINITION: ToolDefinition = {
  name: "memory_remember",
  description:
    "Store one durable fact in long-term memory for future conversations (names, projects, preferences, decisions). Do not store secrets or one-off chit-chat. Set share=true when the fact should be findable from other chats/apps too.",
  inputSchema: {
    type: "object",
    properties: {
      content: { type: "string", description: "The fact to remember, in one or two sentences" },
      share: {
        type: "boolean",
        description: "Also make this fact recallable from other sessions and channels (shared tier)",
      },
    },
    required: ["content"],
    additionalProperties: false,
  },
};

function requiredString(args: Readonly<Record<string, unknown>>, field: string): string {
  const value: unknown = args[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`tool argument "${field}" must be a non-empty string`);
  }
  return value;
}

export function createMemorySearchTool(
  deps: MemoryToolDeps,
): MemoryToolRegistration {
  return {
    definition: SEARCH_DEFINITION,
    handler: (args) => {
      const query = requiredString(args, "query");
      const lines = deps.store.recall(query, deps.scope);
      if (lines.length === 0) {
        return "No memories found.";
      }
      return `## Memories matching "${query}"\n\n${lines.map((line) => `- ${line}`).join("\n")}`;
    },
  };
}

export function createMemoryRememberTool(
  deps: MemoryToolDeps,
): MemoryToolRegistration {
  return {
    definition: REMEMBER_DEFINITION,
    handler: (args) => {
      const content = requiredString(args, "content");
      const share: unknown = args["share"];
      if (share !== undefined && typeof share !== "boolean") {
        throw new TypeError('tool argument "share" must be a boolean when provided');
      }
      const scope =
        share === true ? { kind: "shared" as const, id: "shared" } : deps.scope;
      const result = deps.store.record({
        ...(scope !== undefined ? { scope } : {}),
        sessionId: deps.sessionId ?? "memory-tool",
        role: "assistant",
        content,
      });
      if (!result.recorded) {
        return result.reason === "secret-shaped"
          ? "Not stored: content looks like a credential. Rephrase without secrets."
          : "Not stored: empty content.";
      }
      return `Memorized (id ${result.id.slice(0, 8)}).`;
    },
  };
}

export function createMemoryTools(deps: MemoryToolDeps): MemoryToolRegistration[] {
  return [createMemorySearchTool(deps), createMemoryRememberTool(deps)];
}
