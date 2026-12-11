import type {
  ModelSelection,
  RouterDecision,
  WorkerFailure,
  WorkerRef,
  WorkerReport,
} from "../../protocol/index.ts";
import type { DiscoveredInstruction } from "../../prompts/index.ts";
import type { ModelClient, ModelEndpoint } from "../model-access/index.ts";
import type { ToolRegistry } from "../tools/index.ts";
import type { MemoryHooks, MemoryScope } from "./memory-hooks.ts";

/**
 * Events published while a run is in progress: Router output and
 * decisions, model selections, and Worker lifecycle/output (V1-11).
 * Payload shapes mirror the protocol events in `src/protocol/`.
 */
export type RouterEventInput =
  | { type: "assistant.delta"; text: string }
  | { type: "assistant.completed"; text: string; finishReason?: string }
  | { type: "router.decision"; decision: RouterDecision }
  | { type: "model.selection"; selection: ModelSelection }
  | { type: "worker.queued"; workItemId: string; worker: WorkerRef; modelId?: string }
  | {
      type: "worker.started";
      workItemId: string;
      worker: WorkerRef;
      modelId?: string;
      startedAt: string;
    }
  | { type: "worker.output"; workItemId: string; text: string }
  | { type: "worker.completed"; workItemId: string; report: WorkerReport }
  | { type: "worker.failed"; workItemId: string; failure: WorkerFailure }
  | { type: "worker.timed_out"; workItemId: string; failure: WorkerFailure };

/** Receives Router events; the Session service binds one per session. */
export interface RouterEventSink {
  publish(event: RouterEventInput): void;
}

export interface RouterRunInput {
  sessionId: string;
  userText: string;
  signal?: AbortSignal;
  /**
   * Server-internal memory scope for this run (V2-03). Threaded into
   * the memory hooks; absent means the store falls back to `local`.
   * This is not part of the wire protocol.
   */
  memoryScope?: MemoryScope;
}

export interface RouterRunResult {
  status: "completed" | "failed" | "cancelled";
  text: string;
  turns: number;
  toolCalls: number;
  error?: string;
}

/** Runs one user message to completion for a session. */
export type SessionRunner = (
  input: RouterRunInput & { sink: RouterEventSink },
) => Promise<RouterRunResult>;

/**
 * Automatic context summarization (V2-03): when the estimated context
 * grows past `maxEstimatedTokens`, older middle turns are summarized by
 * the Router model itself into one system message (and recorded as a
 * memory), keeping the most recent `keepRecentMessages` intact.
 * `false` disables it; defaults: 8000 tokens / keep 6.
 */
export interface ContextSummarizationOptions {
  maxEstimatedTokens?: number;
  keepRecentMessages?: number;
}

export interface RouterDeps {
  modelClient: ModelClient;
  endpoint: ModelEndpoint;
  model: string;
  toolRegistry: ToolRegistry;
  sink: RouterEventSink;
  promptParts?: {
    workspace?: string;
    skills?: readonly string[];
    modelCatalog?: string;
    discovered?: readonly DiscoveredInstruction[];
  };
  maxTurns?: number;
  modelTimeoutMs?: number;
  /** Reasoning effort for Router model calls (from settings). */
  effort?: import("../../protocol/index.ts").ReasoningEffort;
  summarizeContext?: ContextSummarizationOptions | false;
  memoryHooks?: MemoryHooks;
  onHookError?: (error: unknown) => void;
  now?: () => Date;
}
