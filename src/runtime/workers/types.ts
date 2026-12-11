import type {
  ModelRankingEntry,
  WorkerFailure,
  WorkerKind,
  WorkerReport,
  WorkerState,
} from "../../protocol/index.ts";

/**
 * Work items and Worker runners (V1-11, decisions 0005 and 0010).
 *
 * The Router dispatches a batch of subtasks through the dispatcher
 * tool; each subtask becomes one isolated {@link WorkerWorkItem} run
 * by a {@link WorkerRunner} (native sub-agent, or an ACP harness in
 * V1-06). Runners report structured outcomes and never throw for
 * task-level failures, so one failing Worker never stops the Router.
 */

/** One unit of work dispatched to a Worker, with its lifecycle state. */
export interface WorkerWorkItem {
  id: string;
  title: string;
  task: string;
  taskType: string;
  kind: WorkerKind;
  /** Named ACP harness for kind "acp" items (settings.acpHarnesses key). */
  harness?: string;
  modelId?: string;
  status: WorkerState;
}

/** Per-run context handed to a runner: cancellation plus streamed output. */
export interface WorkerRunContext {
  signal: AbortSignal;
  onOutput(text: string): void;
}

/** The structured outcome of one Worker run. */
export type WorkerRunnerOutcome =
  | { status: "completed"; report: WorkerReport }
  | { status: "failed"; failure: WorkerFailure };

/**
 * Runs work items of one kind. Implementations must return failed
 * outcomes for task-level failures (model errors, tool failures,
 * timeouts, turn limits) instead of throwing; throwing is reserved
 * for programmer errors. The ACP runners of V1-06 implement this same
 * contract.
 */
export interface WorkerRunner {
  readonly kind: WorkerKind;
  /** Harness name for ACP runners, carried by Worker events. */
  readonly harness?: string;
  run(item: WorkerWorkItem, context: WorkerRunContext): Promise<WorkerRunnerOutcome>;
}

/** What a model picker is asked to choose a model for. */
export interface WorkerModelRequest {
  taskType: string;
  title: string;
  workItemId: string;
}

/** The picker's choice for one work item. */
export interface WorkerModelPick {
  modelId: string;
  reasons: readonly string[];
  ranking?: readonly ModelRankingEntry[];
  score?: number;
}

/** Chooses a model for a work item; wired by the composition root (V1-08). */
export type WorkerModelPicker = (request: WorkerModelRequest) => Promise<WorkerModelPick>;

/** One subtask in a dispatch batch, as supplied by the Router. */
export interface SubtaskInput {
  title: string;
  task: string;
  taskType?: string;
  modelId?: string;
  kind?: WorkerKind;
  /** Named ACP harness (settings.acpHarnesses key) for kind "acp". */
  harness?: string;
}

/** The per-item result inside a {@link DispatchResult}. */
export interface DispatchResultItem {
  workItemId: string;
  title: string;
  status: WorkerState;
  modelId?: string;
  report?: WorkerReport;
  failure?: WorkerFailure;
}

/**
 * The combined result of a dispatch batch: one deterministic summary
 * string plus every item's outcome in input order. Successes and
 * failures travel together so partial failure never stops the Router
 * (0010).
 */
export interface DispatchResult {
  summary: string;
  results: readonly DispatchResultItem[];
}

/** Guardrail limits for Worker dispatch (0010), on by default. */
export interface WorkerLimits {
  maxConcurrentWorkers: number;
  maxTurnsPerWorker: number;
  timeoutPerWorkerMs: number;
}

/** Defaults: concurrency within the 3-5 band required by 0010. */
export const DEFAULT_WORKER_LIMITS: WorkerLimits = {
  maxConcurrentWorkers: 4,
  maxTurnsPerWorker: 10,
  timeoutPerWorkerMs: 120000,
};
