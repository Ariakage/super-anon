/**
 * Event protocol shared by the headless runtime, the local service, and
 * every frontend (0011). Every event carries the common envelope; the
 * discriminated union is selected by `type`.
 */

/** Fields carried by every protocol event. */
export interface EventEnvelope {
  eventId: string;
  sessionId: string;
  /** Monotonic per-session sequence number, starting at 0. */
  sequence: number;
  /** ISO 8601 timestamp of when the event was produced. */
  timestamp: string;
}

export type WorkerState = "queued" | "running" | "done" | "failed" | "timed_out";

export type WorkerKind = "native" | "acp";

export interface WorkerRef {
  kind: WorkerKind;
  /** Harness name for ACP workers; absent for native workers. */
  harness?: string;
}

export interface WorkerArtifact {
  uri: string;
  title?: string;
}

export interface WorkerReport {
  summary: string;
  artifacts: readonly WorkerArtifact[];
  errors: readonly string[];
}

export type WorkerFailureKind = "error" | "timeout" | "turn_limit" | "abnormal_exit";

export interface WorkerFailure {
  kind: WorkerFailureKind;
  message: string;
  partialOutput?: string;
}

export interface RouterSubtask {
  id: string;
  title: string;
  workItemId?: string;
}

export interface RouterDecision {
  summary: string;
  subtasks: readonly RouterSubtask[];
}

export interface ModelRankingEntry {
  modelId: string;
  rank: number;
  score?: number;
}

export interface ModelSelection {
  taskType: string;
  workItemId?: string;
  ranking: readonly ModelRankingEntry[];
  pick?: string;
  reasons: readonly string[];
}

export interface SessionCreatedEvent extends EventEnvelope {
  type: "session.created";
  title?: string;
}

export interface SessionClosedEvent extends EventEnvelope {
  type: "session.closed";
  reason?: string;
}

export interface RouterDecisionEvent extends EventEnvelope {
  type: "router.decision";
  decision: RouterDecision;
}

export interface ModelSelectionEvent extends EventEnvelope {
  type: "model.selection";
  selection: ModelSelection;
}

export interface WorkerQueuedEvent extends EventEnvelope {
  type: "worker.queued";
  workItemId: string;
  worker: WorkerRef;
  modelId?: string;
}

export interface WorkerStartedEvent extends EventEnvelope {
  type: "worker.started";
  workItemId: string;
  worker: WorkerRef;
  modelId?: string;
  startedAt: string;
}

export interface WorkerOutputEvent extends EventEnvelope {
  type: "worker.output";
  workItemId: string;
  text: string;
}

export interface WorkerCompletedEvent extends EventEnvelope {
  type: "worker.completed";
  workItemId: string;
  report: WorkerReport;
}

export interface WorkerFailedEvent extends EventEnvelope {
  type: "worker.failed";
  workItemId: string;
  failure: WorkerFailure;
}

export interface WorkerTimedOutEvent extends EventEnvelope {
  type: "worker.timed_out";
  workItemId: string;
  failure: WorkerFailure;
}

export interface AssistantDeltaEvent extends EventEnvelope {
  type: "assistant.delta";
  text: string;
}

export interface AssistantCompletedEvent extends EventEnvelope {
  type: "assistant.completed";
  text: string;
  finishReason?: string;
}

export type ProtocolEvent =
  | SessionCreatedEvent
  | SessionClosedEvent
  | RouterDecisionEvent
  | ModelSelectionEvent
  | WorkerQueuedEvent
  | WorkerStartedEvent
  | WorkerOutputEvent
  | WorkerCompletedEvent
  | WorkerFailedEvent
  | WorkerTimedOutEvent
  | AssistantDeltaEvent
  | AssistantCompletedEvent;

export type EventType = ProtocolEvent["type"];
