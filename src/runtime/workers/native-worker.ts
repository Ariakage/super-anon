import { assemblePrompt } from "../../prompts/index.ts";
import type { DiscoveredInstruction } from "../../prompts/index.ts";
import type {
  ModelClient,
  ModelEndpoint,
  ModelMessage,
  ModelToolCall,
  ToolSpec,
} from "../model-access/index.ts";
import { ModelAccessError } from "../model-access/index.ts";
import type { ToolRegistry, ToolResult } from "../tools/index.ts";
import { DEFAULT_WORKER_LIMITS } from "./types.ts";
import type {
  WorkerRunner,
  WorkerRunnerOutcome,
  WorkerWorkItem,
} from "./types.ts";
import type { WorkerFailureKind } from "../../protocol/index.ts";

export interface NativeWorkerPromptParts {
  workspace?: string;
  skills?: readonly string[];
  modelCatalog?: string;
  discovered?: readonly DiscoveredInstruction[];
}

export interface NativeWorkerDeps {
  modelClient: ModelClient;
  resolveEndpoint(modelId: string): ModelEndpoint;
  /** Reasoning effort for a model id (settings/registry resolution). */
  resolveEffort?(modelId: string): import("../../protocol/index.ts").ReasoningEffort | undefined;
  toolRegistry?: ToolRegistry;
  maxTurns?: number;
  timeoutMs?: number;
  now?: () => Date;
  promptParts?: NativeWorkerPromptParts;
}

const ABORTED = Symbol("native-worker-aborted");

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
 * Creates a native Worker runner (0005): anon's own isolated agent
 * loop on the picked model. It never dispatches other Workers, never
 * talks to the user, and reports a compact structured outcome. Model
 * and tool failures come back as failed outcomes; this runner does
 * not throw for task-level failures.
 *
 * Timeout classification: the runner's own timer produces a failed
 * outcome of kind `timeout`. A caller abort (the dispatcher's signal
 * without its timeout firing, or any outer caller) produces kind
 * `error` with an abort message; the dispatcher reclassifies its own
 * timeout as a `worker.timed_out` event regardless of this outcome.
 */
export function createNativeWorkerRunner(deps: NativeWorkerDeps): WorkerRunner {
  if (typeof deps.modelClient?.stream !== "function") {
    throw new TypeError("Native worker modelClient must provide stream()");
  }
  if (typeof deps.resolveEndpoint !== "function") {
    throw new TypeError("Native worker resolveEndpoint must be a function");
  }
  const maxTurns = deps.maxTurns ?? DEFAULT_WORKER_LIMITS.maxTurnsPerWorker;
  if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
    throw new TypeError(
      `Native worker maxTurns must be a positive integer, got ${String(deps.maxTurns)}`,
    );
  }
  const timeoutMs = deps.timeoutMs ?? DEFAULT_WORKER_LIMITS.timeoutPerWorkerMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError(
      `Native worker timeoutMs must be a positive number, got ${String(deps.timeoutMs)}`,
    );
  }
  const now = deps.now ?? (() => new Date());

  return {
    kind: "native",

    async run(item: WorkerWorkItem, context): Promise<WorkerRunnerOutcome> {
      let accumulated = "";
      const fail = (kind: WorkerFailureKind, message: string): WorkerRunnerOutcome => ({
        status: "failed",
        failure: {
          kind,
          message,
          ...(accumulated !== "" ? { partialOutput: accumulated } : {}),
        },
      });

      const modelId = item.modelId;
      if (modelId === undefined || modelId.trim() === "") {
        return fail("error", "native worker has no modelId");
      }

      let endpoint: ModelEndpoint;
      try {
        endpoint = deps.resolveEndpoint(modelId);
      } catch (error) {
        return fail("error", errorMessage(error));
      }

      if (context.signal.aborted) {
        return fail("error", "Native worker aborted");
      }

      const assembled = assemblePrompt({
        role: "worker",
        ...(deps.toolRegistry !== undefined
          ? {
              toolDefinitions: deps.toolRegistry
                .listDefinitions()
                .map((definition) => JSON.stringify(definition)),
            }
          : {}),
        ...(deps.promptParts ?? {}),
        now: now(),
        workItemState: `Work item ${item.id}: ${item.title}\nTask: ${item.task}`,
      });

      const history: ModelMessage[] = [
        { role: "system", content: assembled.text },
        { role: "user", content: item.task },
      ];
      const toolSpecs: ToolSpec[] =
        deps.toolRegistry !== undefined ? toToolSpecs(deps.toolRegistry) : [];

      // Combine the caller signal with this runner's own timeout. The
      // abort promise lets consumption stop promptly even when a
      // stream or tool ignores the signal.
      const controller = new AbortController();
      const signal = controller.signal;
      let timedOut = false;
      let rejectAbort: ((reason: unknown) => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        rejectAbort = reject;
      });
      // Pre-handle so rejection between races is never unhandled;
      // Promise.race still observes it through its own handlers.
      abortPromise.catch(() => undefined);

      const abortOutcome = (): WorkerRunnerOutcome =>
        timedOut
          ? fail("timeout", `Native worker timed out after ${timeoutMs}ms`)
          : fail("error", "Native worker aborted");

      const classifyError = (error: unknown): WorkerRunnerOutcome => {
        if (error === ABORTED || signal.aborted) {
          return abortOutcome();
        }
        if (error instanceof ModelAccessError) {
          if (error.kind === "timeout") {
            return fail("timeout", error.message);
          }
          if (error.kind === "aborted") {
            return fail("error", error.message !== "" ? error.message : "Native worker aborted");
          }
        }
        return fail("error", errorMessage(error));
      };

      const onCallerAbort = (): void => {
        controller.abort();
        rejectAbort?.(ABORTED);
      };
      if (context.signal.aborted) {
        onCallerAbort();
      } else {
        context.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        rejectAbort?.(ABORTED);
      }, timeoutMs);

      try {
        for (let turn = 1; turn <= maxTurns; turn += 1) {
          if (signal.aborted) {
            return abortOutcome();
          }

          let turnText = "";
          const turnToolCalls: ModelToolCall[] = [];

          try {
            const effort = deps.resolveEffort?.(modelId);
            const iterable = deps.modelClient.stream(
              endpoint,
              {
                model: modelId,
                messages: history,
                tools: toolSpecs,
                ...(effort !== undefined ? { effort } : {}),
              },
              { signal },
            );
            const iterator = iterable[Symbol.asyncIterator]();
            let finished = false;
            while (!finished) {
              if (signal.aborted) {
                return abortOutcome();
              }
              const nextPromise = iterator.next();
              let step: IteratorResult<
                | { type: "text_delta"; text: string }
                | { type: "tool_call"; call: ModelToolCall }
                | { type: "done"; finishReason: string }
              >;
              try {
                step = await Promise.race([nextPromise, abortPromise]);
              } catch (error) {
                nextPromise.catch(() => undefined);
                try {
                  const returned = iterator.return?.();
                  if (returned !== undefined) {
                    void Promise.resolve(returned).catch(() => undefined);
                  }
                } catch {
                  // Best-effort iterator cleanup only.
                }
                throw error;
              }
              if (step.done) {
                break;
              }
              const event = step.value;
              switch (event.type) {
                case "text_delta":
                  turnText += event.text;
                  accumulated += event.text;
                  context.onOutput(event.text);
                  break;
                case "tool_call":
                  turnToolCalls.push(event.call);
                  break;
                case "done":
                  finished = true;
                  break;
              }
            }
            if (finished) {
              try {
                const returned = iterator.return?.();
                if (returned !== undefined) {
                  void Promise.resolve(returned).catch(() => undefined);
                }
              } catch {
                // Best-effort iterator cleanup only.
              }
            }
          } catch (error) {
            return classifyError(error);
          }

          if (signal.aborted) {
            return abortOutcome();
          }

          if (turnToolCalls.length === 0) {
            return {
              status: "completed",
              report: { summary: turnText, artifacts: [], errors: [] },
            };
          }

          const registry = deps.toolRegistry;
          if (registry === undefined) {
            return fail("error", "native worker has no tool registry");
          }

          const results: ToolResult[] = [];
          for (const call of turnToolCalls) {
            if (signal.aborted) {
              return abortOutcome();
            }
            let result: ToolResult;
            const execution = registry.executeTool(
              { id: call.id, name: call.name, arguments: call.arguments },
              { signal },
            );
            try {
              result = await Promise.race([execution, abortPromise]);
            } catch (error) {
              if (error === ABORTED || signal.aborted) {
                execution.catch(() => undefined);
                return abortOutcome();
              }
              result = {
                ok: false,
                callId: call.id,
                name: call.name,
                error: errorMessage(error),
              };
            }
            results.push(result);
          }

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

          if (signal.aborted) {
            return abortOutcome();
          }
          if (turn >= maxTurns) {
            return fail("turn_limit", `Native worker exceeded maxTurns (${maxTurns})`);
          }
        }

        return fail("turn_limit", `Native worker exceeded maxTurns (${maxTurns})`);
      } finally {
        clearTimeout(timer);
        context.signal.removeEventListener("abort", onCallerAbort);
      }
    },
  };
}
