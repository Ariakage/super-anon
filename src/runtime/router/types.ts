import type { RouterDecision } from "../../protocol/index.ts";
import type { DiscoveredInstruction } from "../../prompts/index.ts";
import type { ModelClient, ModelEndpoint } from "../model-access/index.ts";
import type { ToolRegistry } from "../tools/index.ts";
import type { MemoryHooks } from "./memory-hooks.ts";

/** Events the Router loop publishes while a run is in progress. */
export type RouterEventInput =
  | { type: "assistant.delta"; text: string }
  | { type: "assistant.completed"; text: string; finishReason?: string }
  | { type: "router.decision"; decision: RouterDecision };

/** Receives Router events; the Session service binds one per session. */
export interface RouterEventSink {
  publish(event: RouterEventInput): void;
}

export interface RouterRunInput {
  sessionId: string;
  userText: string;
  signal?: AbortSignal;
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
  memoryHooks?: MemoryHooks;
  onHookError?: (error: unknown) => void;
  now?: () => Date;
}
