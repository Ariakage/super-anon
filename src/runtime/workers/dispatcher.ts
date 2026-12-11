import type {
  WorkerFailure,
  WorkerRef,
  WorkerReport,
} from "../../protocol/index.ts";
import type { RouterEventSink } from "../router/types.ts";
import type { ToolDefinition, ToolHandler } from "../tools/index.ts";
import { isPlainObject } from "../tools/index.ts";
import { DEFAULT_WORKER_LIMITS } from "./types.ts";
import type {
  DispatchResult,
  DispatchResultItem,
  SubtaskInput,
  WorkerLimits,
  WorkerModelPicker,
  WorkerRunner,
  WorkerRunnerOutcome,
  WorkerWorkItem,
} from "./types.ts";

export interface WorkerDispatcherDeps {
  runners: {
    native: WorkerRunner;
    acp?: WorkerRunner;
    /** Named ACP harnesses (settings.acpHarnesses keys), selected per subtask. */
    acpRunners?: Readonly<Record<string, WorkerRunner>>;
  };
  sink: RouterEventSink;
  picker?: WorkerModelPicker;
  limits?: Partial<WorkerLimits>;
  idFactory?: () => string;
  now?: () => Date;
}

/** The tool returned by {@link createDispatchTool}. */
export interface DispatchTool {
  definition: ToolDefinition;
  handler: ToolHandler;
}

const TIMEOUT = Symbol("worker-dispatch-timeout");

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const WORKER_FAILURE_KINDS: readonly string[] = [
  "error",
  "timeout",
  "turn_limit",
  "abnormal_exit",
];

/** Runner output crosses a trust boundary, so shapes are checked before publishing. */
function isValidWorkerReport(value: unknown): value is WorkerReport {
  return (
    isPlainObject(value) &&
    typeof value.summary === "string" &&
    Array.isArray(value.artifacts) &&
    value.artifacts.every(
      (artifact) => isPlainObject(artifact) && typeof artifact.uri === "string",
    ) &&
    Array.isArray(value.errors) &&
    value.errors.every((error) => typeof error === "string")
  );
}

function isValidWorkerFailure(value: unknown): value is WorkerFailure {
  return (
    isPlainObject(value) &&
    typeof value.kind === "string" &&
    WORKER_FAILURE_KINDS.includes(value.kind) &&
    typeof value.message === "string" &&
    (value.partialOutput === undefined || typeof value.partialOutput === "string")
  );
}

function workerRefFor(item: WorkerWorkItem, runner?: WorkerRunner): WorkerRef {
  return item.kind === "native"
    ? { kind: "native" }
    : { kind: "acp", harness: runner?.harness ?? "acp" };
}

function resolveWorkerLimits(partial: Partial<WorkerLimits> | undefined): WorkerLimits {
  const limits: WorkerLimits = { ...DEFAULT_WORKER_LIMITS, ...(partial ?? {}) };
  if (!Number.isInteger(limits.maxConcurrentWorkers) || limits.maxConcurrentWorkers <= 0) {
    throw new TypeError(
      `Worker limits maxConcurrentWorkers must be a positive integer, got ${String(limits.maxConcurrentWorkers)}`,
    );
  }
  if (!Number.isInteger(limits.maxTurnsPerWorker) || limits.maxTurnsPerWorker <= 0) {
    throw new TypeError(
      `Worker limits maxTurnsPerWorker must be a positive integer, got ${String(limits.maxTurnsPerWorker)}`,
    );
  }
  if (!Number.isFinite(limits.timeoutPerWorkerMs) || limits.timeoutPerWorkerMs <= 0) {
    throw new TypeError(
      `Worker limits timeoutPerWorkerMs must be a positive number, got ${String(limits.timeoutPerWorkerMs)}`,
    );
  }
  return limits;
}

/**
 * Validates a dispatch batch. Invalid batches are programmer/tool
 * schema errors and throw TypeError; per-subtask runtime failures
 * never reach here and become failed results instead.
 */
function validateSubtasks(value: unknown): SubtaskInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError("dispatch requires a non-empty subtasks array");
  }
  return value.map((entry, index): SubtaskInput => {
    if (!isPlainObject(entry)) {
      throw new TypeError(`Subtask ${index} must be an object`);
    }
    const title = entry["title"];
    if (typeof title !== "string" || title.trim() === "") {
      throw new TypeError(`Subtask ${index} requires a non-empty string title`);
    }
    const task = entry["task"];
    if (typeof task !== "string" || task.trim() === "") {
      throw new TypeError(`Subtask ${index} requires a non-empty string task`);
    }
    const taskType = entry["taskType"];
    if (taskType !== undefined && (typeof taskType !== "string" || taskType.trim() === "")) {
      throw new TypeError(`Subtask ${index} taskType must be a non-empty string`);
    }
    const modelId = entry["modelId"];
    if (modelId !== undefined && (typeof modelId !== "string" || modelId.trim() === "")) {
      throw new TypeError(`Subtask ${index} modelId must be a non-empty string`);
    }
    const kind = entry["kind"];
    if (kind !== undefined && kind !== "native" && kind !== "acp") {
      throw new TypeError(`Subtask ${index} kind must be "native" or "acp"`);
    }
    const harness = entry["harness"];
    if (harness !== undefined && (typeof harness !== "string" || harness.trim() === "")) {
      throw new TypeError(`Subtask ${index} harness must be a non-empty string`);
    }
    return {
      title,
      task,
      ...(taskType !== undefined ? { taskType } : {}),
      ...(modelId !== undefined ? { modelId } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(harness !== undefined ? { harness } : {}),
    };
  });
}

/**
 * Validates tool arguments for the dispatch tool. The registry has
 * already schema-checked arguments on the normal path; this guards
 * direct handler calls and produces the TypeError the registry
 * converts to an `ok: false` tool result.
 */
function extractSubtasks(args: unknown): SubtaskInput[] {
  if (!isPlainObject(args)) {
    throw new TypeError("dispatch_workers requires an object argument");
  }
  return validateSubtasks(args["subtasks"]);
}

function buildSummary(results: readonly DispatchResultItem[]): string {
  const doneCount = results.filter((result) => result.status === "done").length;
  const lines = [`Completed ${doneCount}/${results.length} workers.`];
  for (const result of results) {
    if (result.status === "done") {
      lines.push(
        `- [done] ${result.title} (${result.modelId ?? "no model"}): ${result.report?.summary ?? ""}`,
      );
    } else {
      lines.push(`- [${result.status}] ${result.title}: ${result.failure?.message ?? "failed"}`);
    }
  }
  return lines.join("\n");
}

/** FIFO counting semaphore bounding concurrent Workers (0010). */
class Semaphore {
  #permits: number;
  readonly #waiters: (() => void)[] = [];

  constructor(permits: number) {
    this.#permits = permits;
  }

  async acquire(): Promise<void> {
    if (this.#permits > 0 && this.#waiters.length === 0) {
      this.#permits -= 1;
      return;
    }
    // On release the slot is handed directly to the oldest waiter,
    // so the woken waiter does not decrement permits again.
    await new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  release(): void {
    const next = this.#waiters.shift();
    if (next !== undefined) {
      next();
    } else {
      this.#permits += 1;
    }
  }
}

/**
 * Dispatches subtasks to Workers concurrently under the guardrail
 * limits (0010). Every item is queued first (in input order, with its
 * resolved model), started only when a concurrency slot frees, and
 * reported through the session sink. `dispatch` awaits every item,
 * then returns one combined result — successes and failures together,
 * in input order — so partial failure never stops the Router.
 *
 * Model selection events mirror the selector outcome: when a picker
 * is consulted the event carries its ranking, pick, and reasons;
 * when the Router supplies a modelId directly the event carries a
 * single-entry ranking and the reason "Supplied by the Router.".
 * Publishing in both cases keeps frontends uniformly informed.
 */
export class WorkerDispatcher {
  readonly #runners: {
    native: WorkerRunner;
    acp?: WorkerRunner;
    acpRunners?: Readonly<Record<string, WorkerRunner>>;
  };
  readonly #sink: RouterEventSink;
  readonly #picker: WorkerModelPicker | undefined;
  readonly #limits: WorkerLimits;
  readonly #idFactory: () => string;
  readonly #now: () => Date;

  constructor(deps: WorkerDispatcherDeps) {
    if (typeof deps.runners?.native?.run !== "function") {
      throw new TypeError("WorkerDispatcher requires a native runner with run()");
    }
    if (deps.runners.acp !== undefined && typeof deps.runners.acp.run !== "function") {
      throw new TypeError("WorkerDispatcher acp runner must provide run()");
    }
    if (deps.runners.acpRunners !== undefined) {
      for (const [name, runner] of Object.entries(deps.runners.acpRunners)) {
        if (typeof runner?.run !== "function") {
          throw new TypeError(`WorkerDispatcher acp harness "${name}" must provide run()`);
        }
      }
    }
    if (typeof deps.sink?.publish !== "function") {
      throw new TypeError("WorkerDispatcher requires a sink with publish()");
    }
    this.#runners = deps.runners;
    this.#sink = deps.sink;
    this.#picker = deps.picker;
    this.#limits = resolveWorkerLimits(deps.limits);
    this.#idFactory = deps.idFactory ?? (() => crypto.randomUUID());
    this.#now = deps.now ?? (() => new Date());
  }

  async dispatch(subtasks: readonly SubtaskInput[]): Promise<DispatchResult> {
    const inputs = validateSubtasks(subtasks);

    const items: WorkerWorkItem[] = inputs.map((input) => ({
      id: this.#idFactory(),
      title: input.title,
      task: input.task,
      taskType: input.taskType ?? "general",
      kind: input.kind ?? "native",
      ...(input.harness !== undefined ? { harness: input.harness } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      status: "queued",
    }));

    // Resolve a model per item before queueing, publishing the
    // selection outcome. Picker failures are deferred until after
    // the queued events below, so the lifecycle stays
    // queued -> failed with no started event.
    const resolutionFailures = new Map<number, WorkerFailure>();
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === undefined) {
        continue;
      }
      if (item.modelId !== undefined) {
        this.#sink.publish({
          type: "model.selection",
          selection: {
            taskType: item.taskType,
            workItemId: item.id,
            ranking: [{ modelId: item.modelId, rank: 1 }],
            pick: item.modelId,
            reasons: ["Supplied by the Router."],
          },
        });
      } else if (this.#picker !== undefined) {
        try {
          const pick = await this.#picker({
            taskType: item.taskType,
            title: item.title,
            workItemId: item.id,
          });
          if (typeof pick?.modelId !== "string" || pick.modelId.trim() === "") {
            throw new TypeError("Worker model picker must return a non-empty modelId");
          }
          if (!Array.isArray(pick.reasons) || pick.reasons.some((reason) => typeof reason !== "string")) {
            throw new TypeError("Worker model picker must return reasons as an array of strings");
          }
          item.modelId = pick.modelId;
          this.#sink.publish({
            type: "model.selection",
            selection: {
              taskType: item.taskType,
              workItemId: item.id,
              ranking:
                pick.ranking ?? [
                  {
                    modelId: pick.modelId,
                    rank: 1,
                    ...(pick.score !== undefined ? { score: pick.score } : {}),
                  },
                ],
              pick: pick.modelId,
              reasons: pick.reasons,
            },
          });
        } catch (error) {
          resolutionFailures.set(index, { kind: "error", message: errorMessage(error) });
        }
      }
    }

    for (const item of items) {
      this.#sink.publish({
        type: "worker.queued",
        workItemId: item.id,
        worker: workerRefFor(item, this.#runnerFor(item)),
        ...(item.modelId !== undefined ? { modelId: item.modelId } : {}),
      });
    }

    const results: (DispatchResultItem | undefined)[] = items.map(() => undefined);

    // Immediate failures, in input order, before any Worker starts:
    // picker failures, a missing runner for the item's kind, and a
    // native item still without a model.
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === undefined) {
        continue;
      }
      const failure =
        resolutionFailures.get(index) ??
        this.#immediateFailure(item);
      if (failure !== undefined) {
        item.status = "failed";
        this.#sink.publish({ type: "worker.failed", workItemId: item.id, failure });
        results[index] = this.#resultFor(item, { failure });
      }
    }

    const semaphore = new Semaphore(this.#limits.maxConcurrentWorkers);
    await Promise.all(
      items.map(async (item, index) => {
        if (results[index] !== undefined) {
          return;
        }
        const runner = this.#runnerFor(item);
        if (runner === undefined) {
          return; // Unreachable: handled as an immediate failure above.
        }
        await semaphore.acquire();
        try {
          results[index] = await this.#runItem(item, runner);
        } finally {
          semaphore.release();
        }
      }),
    );

    const settled: DispatchResultItem[] = results.map((result, index) => {
      if (result === undefined) {
        throw new Error(`Worker dispatch internal error: item ${index} has no result`);
      }
      return result;
    });

    return { summary: buildSummary(settled), results: settled };
  }

  #runnerFor(item: WorkerWorkItem): WorkerRunner | undefined {
    if (item.kind === "native") {
      return this.#runners.native;
    }
    if (item.harness !== undefined) {
      return this.#runners.acpRunners?.[item.harness];
    }
    return this.#runners.acp;
  }

  #immediateFailure(item: WorkerWorkItem): WorkerFailure | undefined {
    if (this.#runnerFor(item) === undefined) {
      return {
        kind: "error",
        message:
          item.kind === "acp" && item.harness !== undefined
            ? `no acp harness "${item.harness}" configured`
            : `no ${item.kind} worker runner configured`,
      };
    }
    if (item.kind === "native" && item.modelId === undefined) {
      return { kind: "error", message: "native worker has no modelId" };
    }
    return undefined;
  }

  #resultFor(
    item: WorkerWorkItem,
    outcome: { report?: DispatchResultItem["report"]; failure?: WorkerFailure },
  ): DispatchResultItem {
    return {
      workItemId: item.id,
      title: item.title,
      status: item.status,
      ...(item.modelId !== undefined ? { modelId: item.modelId } : {}),
      ...(outcome.report !== undefined ? { report: outcome.report } : {}),
      ...(outcome.failure !== undefined ? { failure: outcome.failure } : {}),
    };
  }

  async #runItem(item: WorkerWorkItem, runner: WorkerRunner): Promise<DispatchResultItem> {
    const timeoutPerWorkerMs = this.#limits.timeoutPerWorkerMs;
    item.status = "running";
    this.#sink.publish({
      type: "worker.started",
      workItemId: item.id,
      worker: workerRefFor(item, runner),
      ...(item.modelId !== undefined ? { modelId: item.modelId } : {}),
      startedAt: this.#now().toISOString(),
    });

    const controller = new AbortController();
    let settled = false;
    let timedOut = false;
    let resolveTimeout: ((value: typeof TIMEOUT) => void) | undefined;
    const timeoutPromise = new Promise<typeof TIMEOUT>((resolve) => {
      resolveTimeout = resolve;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolveTimeout?.(TIMEOUT);
    }, timeoutPerWorkerMs);

    const timeoutFailure = (): WorkerFailure => ({
      kind: "timeout",
      message: `Worker timed out after ${timeoutPerWorkerMs}ms`,
    });

    const runnerPromise: Promise<WorkerRunnerOutcome> = (async () =>
      runner.run(item, {
        signal: controller.signal,
        onOutput: (text: string): void => {
          if (!settled && !timedOut) {
            this.#sink.publish({ type: "worker.output", workItemId: item.id, text });
          }
        },
      }))();

    let raced: WorkerRunnerOutcome | typeof TIMEOUT;
    try {
      raced = await Promise.race([runnerPromise, timeoutPromise]);
    } catch (error) {
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        const failure = timeoutFailure();
        item.status = "timed_out";
        this.#sink.publish({ type: "worker.timed_out", workItemId: item.id, failure });
        return this.#resultFor(item, { failure });
      }
      const failure: WorkerFailure = { kind: "error", message: errorMessage(error) };
      item.status = "failed";
      this.#sink.publish({ type: "worker.failed", workItemId: item.id, failure });
      return this.#resultFor(item, { failure });
    }
    clearTimeout(timer);
    settled = true;

    // The dispatcher's own timeout classifies as timed_out regardless
    // of the outcome the runner races back after being aborted.
    if (timedOut || raced === TIMEOUT) {
      runnerPromise.catch(() => undefined);
      const failure = timeoutFailure();
      item.status = "timed_out";
      this.#sink.publish({ type: "worker.timed_out", workItemId: item.id, failure });
      return this.#resultFor(item, { failure });
    }

    const outcome = raced;
    if (
      !isPlainObject(outcome) ||
      (outcome.status !== "completed" && outcome.status !== "failed")
    ) {
      const failure: WorkerFailure = {
        kind: "error",
        message: "worker runner returned an invalid outcome",
      };
      item.status = "failed";
      this.#sink.publish({ type: "worker.failed", workItemId: item.id, failure });
      return this.#resultFor(item, { failure });
    }

    if (outcome.status === "completed") {
      const report = outcome.report;
      if (!isValidWorkerReport(report)) {
        const failure: WorkerFailure = {
          kind: "error",
          message: "worker runner returned an invalid report",
        };
        item.status = "failed";
        this.#sink.publish({ type: "worker.failed", workItemId: item.id, failure });
        return this.#resultFor(item, { failure });
      }
      item.status = "done";
      this.#sink.publish({ type: "worker.completed", workItemId: item.id, report });
      return this.#resultFor(item, { report });
    }

    const failure = outcome.failure;
    if (!isValidWorkerFailure(failure)) {
      const invalid: WorkerFailure = {
        kind: "error",
        message: "worker runner returned an invalid failure",
      };
      item.status = "failed";
      this.#sink.publish({ type: "worker.failed", workItemId: item.id, failure: invalid });
      return this.#resultFor(item, { failure: invalid });
    }
    item.status = "failed";
    this.#sink.publish({ type: "worker.failed", workItemId: item.id, failure });
    return this.#resultFor(item, { failure });
  }
}

/**
 * Registers concurrent Worker dispatch as the `dispatch_workers`
 * tool. The composition root puts it in the Router's ToolRegistry;
 * the Router loop itself is unchanged. The handler returns the
 * combined {@link DispatchResult} as tool content, so the Router
 * receives successes and failures together and keeps going.
 */
export function createDispatchTool(dispatcher: WorkerDispatcher): DispatchTool {
  if (typeof dispatcher?.dispatch !== "function") {
    throw new TypeError("createDispatchTool requires a WorkerDispatcher");
  }
  const definition: ToolDefinition = {
    name: "dispatch_workers",
    description:
      "Dispatch subtasks to Workers concurrently and wait for all of them to settle. " +
      "Returns one combined result with every Worker's structured report or failure; " +
      "partial failures are included rather than stopping the run. Independent subtasks " +
      "should be dispatched together in one call.",
    inputSchema: {
      type: "object",
      properties: {
        subtasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              task: { type: "string" },
              taskType: { type: "string" },
              modelId: { type: "string" },
              kind: { type: "string", enum: ["native", "acp"] },
              harness: { type: "string", description: "Named ACP harness (kind acp only)" },
            },
            required: ["title", "task"],
            additionalProperties: false,
          },
        },
      },
      required: ["subtasks"],
      additionalProperties: false,
    },
  };

  const handler: ToolHandler = (args) => {
    const subtasks = extractSubtasks(args);
    return dispatcher.dispatch(subtasks);
  };

  return { definition, handler };
}
