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
const DEFAULT_SUMMARY_MAX_TOKENS = 8000;
const DEFAULT_SUMMARY_KEEP_RECENT = 6;
const SUMMARIZE_INSTRUCTION =
  "Summarize the following conversation compactly as durable context for continuing it. Preserve facts, decisions, names, ids, file paths and user preferences. Do not add information that is not in the transcript.\n\n";

/** Rough token estimate (chars / 4) used only as a summarization trigger. */
export function estimateTokens(messages: readonly ModelMessage[]): number {
  let chars = 0;
  for (const message of messages) {
    chars += message.content.length;
    if (message.role === "assistant" && message.toolCalls !== undefined) {
      chars += JSON.stringify(message.toolCalls).length;
    }
    if (message.role === "tool") {
      chars += message.toolCallId.length + (message.toolName?.length ?? 0);
    }
  }
  return Math.ceil(chars / 4);
}

function renderTranscript(messages: readonly ModelMessage[]): string {
  return messages
    .map((message) => {
      if (message.role === "tool") {
        return `tool(${message.toolName ?? message.toolCallId}): ${message.content}`;
      }
      let text = message.content;
      if (message.role === "assistant" && message.toolCalls !== undefined) {
        const calls = message.toolCalls
          .map((call) => `${call.name}(${safeJson(call.arguments)})`)
          .join(", ");
        text += ` [tool calls: ${calls}]`;
      }
      return `${message.role}: ${text}`;
    })
    .join("\n");
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "null";
  }
}

/**
 * Resolves summarization settings. `false` disables; otherwise defaults
 * apply. Invalid values are programmer errors (TypeError at construction).
 */
function resolveSummarization(
  options: RouterDeps["summarizeContext"],
): { maxEstimatedTokens: number; keepRecentMessages: number } | undefined {
  if (options === false) {
    return undefined;
  }
  const maxEstimatedTokens =
    options?.maxEstimatedTokens ?? DEFAULT_SUMMARY_MAX_TOKENS;
  const keepRecentMessages =
    options?.keepRecentMessages ?? DEFAULT_SUMMARY_KEEP_RECENT;
  if (!Number.isFinite(maxEstimatedTokens) || maxEstimatedTokens <= 0) {
    throw new TypeError("summarizeContext.maxEstimatedTokens must be a positive finite number");
  }
  if (!Number.isInteger(keepRecentMessages) || keepRecentMessages < 0) {
    throw new TypeError("summarizeContext.keepRecentMessages must be a non-negative integer");
  }
  return { maxEstimatedTokens, keepRecentMessages };
}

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
  readonly #summarization:
    | { maxEstimatedTokens: number; keepRecentMessages: number }
    | undefined;

  constructor(deps: RouterDeps) {
    this.#maxTurns = resolveMaxTurns(deps.model, deps.maxTurns);
    this.#summarization = resolveSummarization(deps.summarizeContext);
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
        content: `## Recalled memory\n\n${recalled.map((line) => `- ${line}`).join("\n")}`,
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
      await this.#maybeSummarizeContext(history, input, signal);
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
          {
            model: deps.model,
            messages: history,
            tools: toolSpecs,
            ...(deps.effort !== undefined ? { effort: deps.effort } : {}),
          },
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

  /**
   * Auto-summarization (V2-03): when the estimated context exceeds the
   * configured budget, older middle turns are summarized by the Router
   * model into one system message (kept recent turns stay verbatim),
   * the summary is published as a router decision, and it is also
   * recorded through the memory hooks as a durable session summary.
   * Failures leave history untouched and never fail the run.
   */
  async #maybeSummarizeContext(
    history: ModelMessage[],
    input: RouterRunInput,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const config = this.#summarization;
    if (config === undefined) {
      return;
    }
    const first = history.findIndex((message) => message.role !== "system");
    if (first < 0) {
      return;
    }
    const endExclusive = history.length - config.keepRecentMessages;
    if (endExclusive - first < 3) {
      return;
    }
    if (estimateTokens(history) <= config.maxEstimatedTokens) {
      return;
    }
    const region = history.slice(first, endExclusive);
    let summary = "";
    try {
      const stream = this.#deps.modelClient.stream(
        this.#deps.endpoint,
        {
          model: this.#deps.model,
          messages: [
            {
              role: "user",
              content: SUMMARIZE_INSTRUCTION + renderTranscript(region),
            },
          ],
        },
        {
          ...(signal !== undefined ? { signal } : {}),
          ...(this.#deps.modelTimeoutMs !== undefined
            ? { timeoutMs: this.#deps.modelTimeoutMs }
            : {}),
        },
      );
      for await (const event of stream) {
        if (signal?.aborted) {
          return;
        }
        if (event.type === "text_delta") {
          summary += event.text;
        }
      }
    } catch (error) {
      this.#reportHookError(error);
      return;
    }
    const trimmed = summary.trim();
    if (trimmed === "") {
      return;
    }
    history.splice(first, endExclusive - first, {
      role: "system",
      content: `Context summary (earlier conversation):\n${trimmed}`,
    });
    this.#deps.sink.publish({
      type: "router.decision",
      decision: {
        summary: `Summarized ${region.length} earlier messages`,
        subtasks: [],
      },
    });
    await this.#record({
      sessionId: input.sessionId,
      role: "assistant",
      content: `Session summary: ${trimmed}`,
      ...(input.memoryScope !== undefined ? { scope: input.memoryScope } : {}),
    });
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
