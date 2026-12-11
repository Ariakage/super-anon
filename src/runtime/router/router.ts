import { assemblePrompt } from "../../prompts/index.ts";
import type {
  ModelClient,
  ModelMessage,
  ToolSpec,
} from "../model-access/index.ts";
import type { ToolRegistry, ToolResult } from "../tools/index.ts";
import type { MemoryHookEntry } from "./memory-hooks.ts";
import type {
  RouterDeps,
  RouterRunInput,
  RouterRunResult,
  SessionRunner,
} from "./types.ts";

const DEFAULT_MAX_TURNS = 20;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Validates the programmer-supplied Router configuration and resolves
 * the turn budget. Invalid configuration is a TypeError thrown at
 * construction time, never a run result.
 */
function resolveMaxTurns(model: string, maxTurns: number | undefined): number {
  if (typeof model !== "string" || model.trim() === "") {
    throw new TypeError("Router model must be a non-empty string");
  }
  const resolved = maxTurns ?? DEFAULT_MAX_TURNS;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new TypeError(
      `Router maxTurns must be a positive integer, got ${String(maxTurns)}`,
    );
  }
  return resolved;
}

function toToolSpecs(registry: ToolRegistry): ToolSpec[] {
  return registry.listDefinitions().map((definition) => {
    const parameters: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(definition.inputSchema)) {
      if (value !== undefined) {
        parameters[key] = value;
      }
    }
    return definition.description !== undefined
      ? { name: definition.name, description: definition.description, parameters }
      : { name: definition.name, parameters };
  });
}

function formatToolResult(result: ToolResult): string {
  if (!result.ok) {
    return result.error;
  }
  if (typeof result.content === "string") {
    return result.content;
  }
  try {
    return JSON.stringify(result.content) ?? String(result.content);
  } catch {
    return String(result.content);
  }
}

/**
 * The Router loop for one run: assemble the system prompt once, stream
 * the model, execute tool calls through the registry, and feed the
 * results back until the model answers without tool calls, the turn
 * budget is exhausted, the run is aborted, or the model fails.
 *
 * Model and tool failures never throw out of {@link RouterLoop.run};
 * they come back as `failed` (or `cancelled` when aborted) results.
 */
export class RouterLoop {
  readonly #deps: RouterDeps;
  readonly #maxTurns: number;
  readonly #now: () => Date;

  constructor(deps: RouterDeps) {
    this.#maxTurns = resolveMaxTurns(deps.model, deps.maxTurns);
    this.#deps = deps;
    this.#now = deps.now ?? (() => new Date());
  }

  async run(input: RouterRunInput): Promise<RouterRunResult> {
    const signal = input.signal;
    if (signal?.aborted) {
      return { status: "cancelled", text: "", turns: 0, toolCalls: 0 };
    }

    const deps = this.#deps;
    const assembled = assemblePrompt({
      role: "router",
      toolDefinitions: deps.toolRegistry
        .listDefinitions()
        .map((definition) => JSON.stringify(definition)),
      ...(deps.promptParts ?? {}),
      now: this.#now(),
    });

    const recalled = await this.#recall(input);
    await this.#record({
      sessionId: input.sessionId,
      role: "user",
      content: input.userText,
      ...(input.memoryScope !== undefined ? { scope: input.memoryScope } : {}),
    });

    const history: ModelMessage[] = [
      { role: "system", content: assembled.text },
    ];
    if (recalled.length > 0) {
      history.push({
        role: "system",
        content: `Recalled memory:\n${recalled.join("\n")}`,
      });
    }
    history.push({ role: "user", content: input.userText });

    const toolSpecs = toToolSpecs(deps.toolRegistry);
    const modelClient: ModelClient = deps.modelClient;

    let turns = 0;
    let toolCalls = 0;
    let lastText = "";

    for (;;) {
      if (signal?.aborted) {
        return { status: "cancelled", text: lastText, turns, toolCalls };
      }
      turns += 1;

      let turnText = "";
      const turnToolCalls: { id: string; name: string; arguments: unknown }[] = [];
      let finishReason: string | undefined;

      try {
        const stream = modelClient.stream(
          deps.endpoint,
          { model: deps.model, messages: history, tools: toolSpecs },
          {
            ...(signal !== undefined ? { signal } : {}),
            ...(deps.modelTimeoutMs !== undefined
              ? { timeoutMs: deps.modelTimeoutMs }
              : {}),
          },
        );
        for await (const event of stream) {
          if (signal?.aborted) {
            return {
              status: "cancelled",
              text: turnText !== "" ? turnText : lastText,
              turns,
              toolCalls,
            };
          }
          switch (event.type) {
            case "text_delta":
              turnText += event.text;
              deps.sink.publish({ type: "assistant.delta", text: event.text });
              break;
            case "tool_call":
              turnToolCalls.push({
                id: event.call.id,
                name: event.call.name,
                arguments: event.call.arguments,
              });
              break;
            case "done":
              finishReason = event.finishReason;
              break;
          }
        }
      } catch (error) {
        const text = turnText !== "" ? turnText : lastText;
        if (signal?.aborted) {
          return { status: "cancelled", text, turns, toolCalls };
        }
        return { status: "failed", text, turns, toolCalls, error: errorMessage(error) };
      }

      if (signal?.aborted) {
        return {
          status: "cancelled",
          text: turnText !== "" ? turnText : lastText,
          turns,
          toolCalls,
        };
      }
      lastText = turnText;

      if (turnToolCalls.length === 0) {
        await this.#record({
          sessionId: input.sessionId,
          role: "assistant",
          content: turnText,
          ...(input.memoryScope !== undefined ? { scope: input.memoryScope } : {}),
        });
        deps.sink.publish({
          type: "assistant.completed",
          text: turnText,
          ...(finishReason !== undefined ? { finishReason } : {}),
        });
        return { status: "completed", text: turnText, turns, toolCalls };
      }

      deps.sink.publish({
        type: "router.decision",
        decision: {
          summary: `Calling tools: ${turnToolCalls.map((call) => call.name).join(", ")}`,
          subtasks: [],
        },
      });

      const results: ToolResult[] = [];
      for (const call of turnToolCalls) {
        let result: ToolResult;
        try {
          result = await deps.toolRegistry.executeTool(
            { id: call.id, name: call.name, arguments: call.arguments },
            signal !== undefined ? { signal } : {},
          );
        } catch (error) {
          result = { ok: false, callId: call.id, name: call.name, error: errorMessage(error) };
        }
        toolCalls += 1;
        results.push(result);
      }

      // Replay the assistant tool calls structurally so strict providers
      // accept the history: adapters map them to each protocol's native
      // tool-call shape and the tool results follow as tool messages.
      history.push({ role: "assistant", content: turnText, toolCalls: turnToolCalls });
      for (let index = 0; index < turnToolCalls.length; index += 1) {
        const call = turnToolCalls[index];
        const result = results[index];
        if (call === undefined || result === undefined) {
          continue;
        }
        history.push({
          role: "tool",
          toolCallId: result.callId ?? call.id ?? call.name,
          toolName: call.name,
          content: formatToolResult(result),
        });
      }

      if (signal?.aborted) {
        return { status: "cancelled", text: lastText, turns, toolCalls };
      }
      if (turns >= this.#maxTurns) {
        return {
          status: "failed",
          text: lastText,
          turns,
          toolCalls,
          error: `Router exceeded maxTurns (${this.#maxTurns})`,
        };
      }
    }
  }

  async #recall(input: RouterRunInput): Promise<readonly string[]> {
    const recall = this.#deps.memoryHooks?.recall;
    if (recall === undefined) {
      return [];
    }
    try {
      const items = await recall(input.userText, {
        sessionId: input.sessionId,
        turn: 0,
        ...(input.memoryScope !== undefined ? { scope: input.memoryScope } : {}),
      });
      if (!Array.isArray(items)) {
        throw new TypeError("Memory recall hook must return an array of strings");
      }
      for (const item of items) {
        if (typeof item !== "string") {
          throw new TypeError("Memory recall hook must return an array of strings");
        }
      }
      return items;
    } catch (error) {
      this.#reportHookError(error);
      return [];
    }
  }

  async #record(entry: MemoryHookEntry): Promise<void> {
    const record = this.#deps.memoryHooks?.record;
    if (record === undefined) {
      return;
    }
    try {
      await record(entry);
    } catch (error) {
      this.#reportHookError(error);
    }
  }

  #reportHookError(error: unknown): void {
    try {
      this.#deps.onHookError?.(error);
    } catch {
      // A failing error handler must not break the run either.
    }
  }
}

/**
 * Adapts {@link RouterLoop} to the {@link SessionRunner} shape the
 * Session service consumes, binding the per-run sink. Configuration is
 * validated eagerly; invalid model or maxTurns throws a TypeError.
 */
export function createRouterRunner(deps: Omit<RouterDeps, "sink">): SessionRunner {
  resolveMaxTurns(deps.model, deps.maxTurns);
  return async (input) => {
    const router = new RouterLoop({ ...deps, sink: input.sink });
    return router.run(input);
  };
}
