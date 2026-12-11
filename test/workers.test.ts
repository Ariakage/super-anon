import { describe, expect, test } from "bun:test";
import type { ProtocolEvent, WorkerKind } from "../src/protocol/index.ts";
import {
  SessionService,
} from "../src/runtime/router/index.ts";
import type {
  RouterEventInput,
  RouterEventSink,
  SessionRunner,
} from "../src/runtime/router/index.ts";
import {
  WorkerDispatcher,
  createDispatchTool,
} from "../src/runtime/workers/index.ts";
import type {
  DispatchResult,
  SubtaskInput,
  WorkerModelPicker,
  WorkerModelRequest,
  WorkerRunner,
  WorkerRunnerOutcome,
  WorkerWorkItem,
} from "../src/runtime/workers/index.ts";
import { ToolRegistry } from "../src/runtime/tools/index.ts";

const fixedNow = (): Date => new Date("2026-12-11T12:00:00.000Z");
const fixedIso = "2026-12-11T12:00:00.000Z";

function collectingSink(): { events: RouterEventInput[]; sink: RouterEventSink } {
  const events: RouterEventInput[] = [];
  return {
    events,
    sink: {
      publish(event: RouterEventInput): void {
        events.push(event);
      },
    },
  };
}

function sequentialIds(prefix: string): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `${prefix}-${counter}`;
  };
}

function completedOutcome(summary: string): WorkerRunnerOutcome {
  return { status: "completed", report: { summary, artifacts: [], errors: [] } };
}

async function flushMicrotasks(turns = 30): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
  }
}

function recordingRunner(
  kind: WorkerKind,
  handler: (item: WorkerWorkItem) => WorkerRunnerOutcome | Promise<WorkerRunnerOutcome>,
): { runner: WorkerRunner; calls: WorkerWorkItem[] } {
  const calls: WorkerWorkItem[] = [];
  const runner: WorkerRunner = {
    kind,
    async run(item: WorkerWorkItem): Promise<WorkerRunnerOutcome> {
      calls.push({ ...item });
      return handler(item);
    },
  };
  return { runner, calls };
}

interface ManualRunner {
  runner: WorkerRunner;
  startedIds: string[];
  activeCount(): number;
  maxActiveCount(): number;
  complete(workItemId: string, outcome: WorkerRunnerOutcome): void;
}

function manualRunner(): ManualRunner {
  let active = 0;
  let maxActive = 0;
  const startedIds: string[] = [];
  const pending = new Map<string, (outcome: WorkerRunnerOutcome) => void>();
  const runner: WorkerRunner = {
    kind: "native",
    run(item: WorkerWorkItem, context): Promise<WorkerRunnerOutcome> {
      active += 1;
      maxActive = Math.max(maxActive, active);
      startedIds.push(item.id);
      context.onOutput(`out:${item.id}`);
      return new Promise<WorkerRunnerOutcome>((resolve) => {
        pending.set(item.id, (outcome) => {
          active -= 1;
          resolve(outcome);
        });
      });
    },
  };
  return {
    runner,
    startedIds,
    activeCount: () => active,
    maxActiveCount: () => maxActive,
    complete(workItemId, outcome) {
      const resolve = pending.get(workItemId);
      if (resolve === undefined) {
        throw new Error(`no pending run for ${workItemId}`);
      }
      pending.delete(workItemId);
      resolve(outcome);
    },
  };
}

function startedIdsOf(events: readonly RouterEventInput[]): string[] {
  return events.flatMap((event) => (event.type === "worker.started" ? [event.workItemId] : []));
}

function queuedIdsOf(events: readonly RouterEventInput[]): string[] {
  return events.flatMap((event) => (event.type === "worker.queued" ? [event.workItemId] : []));
}

describe("WorkerDispatcher", () => {
  test("concurrency limit is respected and queued items start only as slots free", async () => {
    const { events, sink } = collectingSink();
    const manual = manualRunner();
    const dispatcher = new WorkerDispatcher({
      runners: { native: manual.runner },
      sink,
      limits: { maxConcurrentWorkers: 2 },
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });
    const subtasks: SubtaskInput[] = [1, 2, 3, 4, 5].map((n) => ({
      title: `Task ${n}`,
      task: `Do task ${n}`,
      modelId: "model-a",
    }));

    const dispatchPromise = dispatcher.dispatch(subtasks);
    await flushMicrotasks();

    expect(manual.startedIds).toEqual(["w-1", "w-2"]);
    expect(manual.activeCount()).toBe(2);
    expect(manual.maxActiveCount()).toBe(2);
    expect(events.map((event) => event.type)).toEqual([
      "model.selection",
      "model.selection",
      "model.selection",
      "model.selection",
      "model.selection",
      "worker.queued",
      "worker.queued",
      "worker.queued",
      "worker.queued",
      "worker.queued",
      "worker.started",
      "worker.output",
      "worker.started",
      "worker.output",
    ]);
    expect(queuedIdsOf(events)).toEqual(["w-1", "w-2", "w-3", "w-4", "w-5"]);

    manual.complete("w-1", completedOutcome("one"));
    await flushMicrotasks();
    expect(manual.startedIds).toEqual(["w-1", "w-2", "w-3"]);
    expect(manual.activeCount()).toBe(2);

    manual.complete("w-2", completedOutcome("two"));
    await flushMicrotasks();
    expect(manual.startedIds).toEqual(["w-1", "w-2", "w-3", "w-4"]);

    manual.complete("w-3", completedOutcome("three"));
    await flushMicrotasks();
    expect(manual.startedIds).toEqual(["w-1", "w-2", "w-3", "w-4", "w-5"]);
    expect(manual.maxActiveCount()).toBe(2);

    manual.complete("w-4", completedOutcome("four"));
    manual.complete("w-5", completedOutcome("five"));
    const result = await dispatchPromise;

    expect(result.results.map((entry) => entry.workItemId)).toEqual([
      "w-1",
      "w-2",
      "w-3",
      "w-4",
      "w-5",
    ]);
    expect(result.results.map((entry) => entry.status)).toEqual([
      "done",
      "done",
      "done",
      "done",
      "done",
    ]);
    expect(result.summary.split("\n")[0]).toBe("Completed 5/5 workers.");
    expect(startedIdsOf(events)).toEqual(["w-1", "w-2", "w-3", "w-4", "w-5"]);
    expect(manual.maxActiveCount()).toBe(2);
  });

  test("picker is consulted when modelId is absent and its ranking and reasons are published", async () => {
    const { events, sink } = collectingSink();
    const { runner, calls } = recordingRunner("native", (item) =>
      completedOutcome(`ran on ${item.modelId ?? "none"}`),
    );
    const pickerCalls: WorkerModelRequest[] = [];
    const picker: WorkerModelPicker = async (request) => {
      pickerCalls.push(request);
      if (request.title === "Alpha") {
        return {
          modelId: "picked-model",
          reasons: ["fast", "cheap"],
          ranking: [
            { modelId: "picked-model", rank: 1, score: 9 },
            { modelId: "other-model", rank: 2 },
          ],
          score: 9,
        };
      }
      return { modelId: "scored-model", reasons: ["only reason"], score: 7 };
    };
    const dispatcher = new WorkerDispatcher({
      runners: { native: runner },
      sink,
      picker,
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });

    const result = await dispatcher.dispatch([
      { title: "Alpha", task: "Do alpha", taskType: "coding" },
      { title: "Beta", task: "Do beta" },
    ]);

    expect(pickerCalls).toEqual([
      { taskType: "coding", title: "Alpha", workItemId: "w-1" },
      { taskType: "general", title: "Beta", workItemId: "w-2" },
    ]);
    expect(calls.map((item) => item.modelId)).toEqual(["picked-model", "scored-model"]);

    const selections = events.flatMap((event) =>
      event.type === "model.selection" ? [event.selection] : [],
    );
    expect(selections).toEqual([
      {
        taskType: "coding",
        workItemId: "w-1",
        ranking: [
          { modelId: "picked-model", rank: 1, score: 9 },
          { modelId: "other-model", rank: 2 },
        ],
        pick: "picked-model",
        reasons: ["fast", "cheap"],
      },
      {
        taskType: "general",
        workItemId: "w-2",
        ranking: [{ modelId: "scored-model", rank: 1, score: 7 }],
        pick: "scored-model",
        reasons: ["only reason"],
      },
    ]);

    const queued = events.filter((event) => event.type === "worker.queued");
    expect(queued).toEqual([
      { type: "worker.queued", workItemId: "w-1", worker: { kind: "native" }, modelId: "picked-model" },
      { type: "worker.queued", workItemId: "w-2", worker: { kind: "native" }, modelId: "scored-model" },
    ]);
    expect(result.results.map((entry) => entry.modelId)).toEqual([
      "picked-model",
      "scored-model",
    ]);
  });

  test("a supplied modelId does not consult the picker but still publishes a selection", async () => {
    const { events, sink } = collectingSink();
    const { runner } = recordingRunner("native", () => completedOutcome("ok"));
    let pickerCalls = 0;
    const picker: WorkerModelPicker = async () => {
      pickerCalls += 1;
      throw new Error("picker must not be consulted");
    };
    const dispatcher = new WorkerDispatcher({
      runners: { native: runner },
      sink,
      picker,
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });

    const result = await dispatcher.dispatch([
      { title: "Direct", task: "Do it", modelId: "direct-model" },
    ]);

    expect(pickerCalls).toBe(0);
    expect(events).toContainEqual({
      type: "model.selection",
      selection: {
        taskType: "general",
        workItemId: "w-1",
        ranking: [{ modelId: "direct-model", rank: 1 }],
        pick: "direct-model",
        reasons: ["Supplied by the Router."],
      },
    });
    expect(result.results[0]?.modelId).toBe("direct-model");
  });

  test("a picker failure fails only that item after its queued event; others complete", async () => {
    const { events, sink } = collectingSink();
    const { runner } = recordingRunner("native", () => completedOutcome("good summary"));
    const picker: WorkerModelPicker = async (request) => {
      if (request.title === "Bad") {
        throw new Error("selector offline");
      }
      return { modelId: "model-good", reasons: ["picked"] };
    };
    const dispatcher = new WorkerDispatcher({
      runners: { native: runner },
      sink,
      picker,
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });

    const result = await dispatcher.dispatch([
      { title: "Bad", task: "Do bad" },
      { title: "Good", task: "Do good" },
    ]);

    expect(result.results.map((entry) => entry.status)).toEqual(["failed", "done"]);
    expect(result.results[0]?.failure).toEqual({ kind: "error", message: "selector offline" });

    const queuedBadIndex = events.findIndex(
      (event) => event.type === "worker.queued" && event.workItemId === "w-1",
    );
    const failedBadIndex = events.findIndex(
      (event) => event.type === "worker.failed" && event.workItemId === "w-1",
    );
    expect(queuedBadIndex).toBeGreaterThanOrEqual(0);
    expect(failedBadIndex).toBeGreaterThan(queuedBadIndex);
    expect(events[queuedBadIndex]).toEqual({
      type: "worker.queued",
      workItemId: "w-1",
      worker: { kind: "native" },
    });
    expect(startedIdsOf(events)).toEqual(["w-2"]);
    expect(result.summary).toBe(
      [
        "Completed 1/2 workers.",
        "- [failed] Bad: selector offline",
        "- [done] Good (model-good): good summary",
      ].join("\n"),
    );
  });

  test("a missing acp runner fails that item without a started event; others are unaffected", async () => {
    const { events, sink } = collectingSink();
    const { runner } = recordingRunner("native", () => completedOutcome("native done"));
    const dispatcher = new WorkerDispatcher({
      runners: { native: runner },
      sink,
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });

    const result = await dispatcher.dispatch([
      { title: "Native task", task: "Do native", modelId: "model-a" },
      { title: "ACP task", task: "Do acp", kind: "acp", modelId: "model-b" },
    ]);

    expect(result.results.map((entry) => entry.status)).toEqual(["done", "failed"]);
    expect(result.results[1]?.failure).toEqual({
      kind: "error",
      message: "no acp worker runner configured",
    });
    expect(events).toContainEqual({
      type: "worker.queued",
      workItemId: "w-2",
      worker: { kind: "acp", harness: "acp" },
      modelId: "model-b",
    });
    expect(events).toContainEqual({
      type: "worker.failed",
      workItemId: "w-2",
      failure: { kind: "error", message: "no acp worker runner configured" },
    });
    expect(startedIdsOf(events)).toEqual(["w-1"]);
  });

  test("a runner failure publishes worker.failed and the combined summary format is pinned", async () => {
    const { events, sink } = collectingSink();
    const { runner } = recordingRunner("native", (item) =>
      item.title === "Alpha"
        ? completedOutcome("Did thing")
        : {
            status: "failed",
            failure: { kind: "error", message: "nope", partialOutput: "part" },
          },
    );
    const dispatcher = new WorkerDispatcher({
      runners: { native: runner },
      sink,
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });

    const result = await dispatcher.dispatch([
      { title: "Alpha", task: "Do alpha", modelId: "model-a" },
      { title: "Beta", task: "Do beta", modelId: "model-b" },
    ]);

    expect(events).toContainEqual({
      type: "worker.failed",
      workItemId: "w-2",
      failure: { kind: "error", message: "nope", partialOutput: "part" },
    });
    expect(result.results[1]).toEqual({
      workItemId: "w-2",
      title: "Beta",
      status: "failed",
      modelId: "model-b",
      failure: { kind: "error", message: "nope", partialOutput: "part" },
    });
    expect(result.summary).toBe(
      [
        "Completed 1/2 workers.",
        "- [done] Alpha (model-a): Did thing",
        "- [failed] Beta: nope",
      ].join("\n"),
    );
  });

  test("a runner that never settles times out at the dispatcher limit and dispatch still resolves", async () => {
    const { events, sink } = collectingSink();
    const runner: WorkerRunner = {
      kind: "native",
      run(_item: WorkerWorkItem, context): Promise<WorkerRunnerOutcome> {
        context.onOutput("starting");
        return new Promise<WorkerRunnerOutcome>(() => undefined);
      },
    };
    const dispatcher = new WorkerDispatcher({
      runners: { native: runner },
      sink,
      limits: { timeoutPerWorkerMs: 20 },
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });

    const result = await dispatcher.dispatch([
      { title: "Slow", task: "Hang forever", modelId: "slow-model" },
    ]);

    expect(result.results).toEqual([
      {
        workItemId: "w-1",
        title: "Slow",
        status: "timed_out",
        modelId: "slow-model",
        failure: { kind: "timeout", message: "Worker timed out after 20ms" },
      },
    ]);
    expect(events.map((event) => event.type)).toEqual([
      "model.selection",
      "worker.queued",
      "worker.started",
      "worker.output",
      "worker.timed_out",
    ]);
    expect(events).toContainEqual({
      type: "worker.timed_out",
      workItemId: "w-1",
      failure: { kind: "timeout", message: "Worker timed out after 20ms" },
    });
    expect(result.summary).toBe(
      "Completed 0/1 workers.\n- [timed_out] Slow: Worker timed out after 20ms",
    );
  });

  test("malformed runner outcomes become worker.failed instead of breaking dispatch", async () => {
    const { events, sink } = collectingSink();
    const { runner } = recordingRunner("native", (item) =>
      item.title === "Bad report"
        ? ({
            status: "completed",
            report: { summary: 42, artifacts: [], errors: [] },
          } as unknown as WorkerRunnerOutcome)
        : ({
            status: "failed",
            failure: { kind: "bogus", message: "x" },
          } as unknown as WorkerRunnerOutcome),
    );
    const dispatcher = new WorkerDispatcher({
      runners: { native: runner },
      sink,
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });

    const result = await dispatcher.dispatch([
      { title: "Bad report", task: "Do one", modelId: "model-a" },
      { title: "Bad failure", task: "Do two", modelId: "model-a" },
    ]);

    expect(result.results.map((entry) => entry.status)).toEqual(["failed", "failed"]);
    expect(result.results[0]?.failure).toEqual({
      kind: "error",
      message: "worker runner returned an invalid report",
    });
    expect(result.results[1]?.failure).toEqual({
      kind: "error",
      message: "worker runner returned an invalid failure",
    });
    expect(events.filter((event) => event.type === "worker.completed")).toEqual([]);
    expect(events.filter((event) => event.type === "worker.failed")).toHaveLength(2);
  });

  test("invalid batches throw TypeError before any event is published", async () => {
    const { events, sink } = collectingSink();
    const { runner } = recordingRunner("native", () => completedOutcome("ok"));
    const dispatcher = new WorkerDispatcher({
      runners: { native: runner },
      sink,
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });

    await expect(dispatcher.dispatch([])).rejects.toThrow(TypeError);
    await expect(dispatcher.dispatch([{ title: "", task: "x" }])).rejects.toThrow(TypeError);
    await expect(
      dispatcher.dispatch([{ title: "x" } as unknown as SubtaskInput]),
    ).rejects.toThrow(TypeError);
    await expect(
      dispatcher.dispatch([
        { title: "x", task: "y", kind: "bogus" } as unknown as SubtaskInput,
      ]),
    ).rejects.toThrow(TypeError);
    expect(events).toEqual([]);
  });

  test("the dispatch tool runs end-to-end through the ToolRegistry", async () => {
    const { sink } = collectingSink();
    const { runner } = recordingRunner("native", (item) =>
      completedOutcome(`${item.title} done`),
    );
    const dispatcher = new WorkerDispatcher({
      runners: { native: runner },
      sink,
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });
    const registry = new ToolRegistry();
    const tool = createDispatchTool(dispatcher);
    expect(tool.definition.name).toBe("dispatch_workers");
    expect(tool.definition.inputSchema.required).toEqual(["subtasks"]);
    registry.registerTool(tool.definition, tool.handler);

    const result = await registry.executeTool({
      id: "call-1",
      name: "dispatch_workers",
      arguments: {
        subtasks: [
          { title: "Alpha", task: "Do Alpha", modelId: "model-a" },
          { title: "Beta", task: "Do Beta", kind: "native", modelId: "model-b" },
        ],
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.callId).toBe("call-1");
      expect(result.name).toBe("dispatch_workers");
      const content = result.content as DispatchResult;
      expect(content.results.map((entry) => entry.status)).toEqual(["done", "done"]);
      expect(content.summary).toBe(
        [
          "Completed 2/2 workers.",
          "- [done] Alpha (model-a): Alpha done",
          "- [done] Beta (model-b): Beta done",
        ].join("\n"),
      );
    }

    const invalid = await registry.executeTool({
      id: "call-2",
      name: "dispatch_workers",
      arguments: { subtasks: [] },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toContain("non-empty subtasks");
    }
  });

  test("SessionService tracks active work items during dispatch and clears them after", async () => {
    const manual = manualRunner();
    let dispatchResult: DispatchResult | undefined;
    const runner: SessionRunner = async (input) => {
      const dispatcher = new WorkerDispatcher({
        runners: { native: manual.runner },
        sink: input.sink,
        idFactory: sequentialIds("w"),
        now: fixedNow,
      });
      dispatchResult = await dispatcher.dispatch([
        { title: "One", task: "Do one", modelId: "model-a" },
        { title: "Two", task: "Do two", modelId: "model-a" },
      ]);
      return { status: "completed", text: dispatchResult.summary, turns: 1, toolCalls: 1 };
    };
    const service = new SessionService({
      runner,
      now: fixedNow,
      idFactory: sequentialIds("id"),
    });
    const { session } = await service.createSession({ title: "Workers" });

    const events: ProtocolEvent[] = [];
    service.subscribe(session.id, (event) => {
      events.push(event);
    });

    const sendPromise = service.sendMessage(session.id, { content: "go" });
    await flushMicrotasks();

    expect(manual.startedIds).toEqual(["w-1", "w-2"]);
    const midState = await service.getSessionState(session.id);
    expect(midState.busy).toBe(true);
    expect(midState.activeWorkItemIds).toEqual(["w-1", "w-2"]);
    expect(events.map((event) => event.type)).toEqual([
      "model.selection",
      "model.selection",
      "worker.queued",
      "worker.queued",
      "worker.started",
      "worker.output",
      "worker.started",
      "worker.output",
    ]);
    const started = events.find((event) => event.type === "worker.started");
    if (started?.type === "worker.started") {
      expect(started.startedAt).toBe(fixedIso);
      expect(started.modelId).toBe("model-a");
      expect(started.worker).toEqual({ kind: "native" });
    } else {
      throw new Error("expected a worker.started event");
    }

    manual.complete("w-1", completedOutcome("one"));
    await flushMicrotasks();
    expect((await service.getSessionState(session.id)).activeWorkItemIds).toEqual(["w-2"]);

    manual.complete("w-2", completedOutcome("two"));
    await sendPromise;

    const finalState = await service.getSessionState(session.id);
    expect(finalState.busy).toBe(false);
    expect(finalState.activeWorkItemIds).toEqual([]);
    expect(events.map((event) => event.type)).toEqual([
      "model.selection",
      "model.selection",
      "worker.queued",
      "worker.queued",
      "worker.started",
      "worker.output",
      "worker.started",
      "worker.output",
      "worker.completed",
      "worker.completed",
    ]);
    expect(dispatchResult?.results.map((entry) => entry.status)).toEqual(["done", "done"]);
  });

  test("named ACP harness selects its runner; unknown harness fails per-item", async () => {
    const { sink } = collectingSink();
    const completed = (summary: string): WorkerRunnerOutcome => ({
      status: "completed",
      report: { summary, artifacts: [], errors: [] },
    });
    const native = recordingRunner("native", async () => completed("native"));
    const codex = recordingRunner("acp", async () => completed("via codex"));
    const pi = recordingRunner("acp", async () => completed("via pi"));
    const dispatcher = new WorkerDispatcher({
      runners: {
        native: native.runner,
        acpRunners: { codex: codex.runner, pi: pi.runner },
      },
      sink,
      idFactory: sequentialIds("w"),
      now: fixedNow,
    });

    const result = await dispatcher.dispatch([
      { title: "A", task: "do a", kind: "acp", harness: "codex" },
      { title: "B", task: "do b", kind: "acp", harness: "pi" },
      { title: "C", task: "do c", kind: "acp", harness: "missing" },
    ]);

    expect(codex.calls.map((c) => c.title)).toEqual(["A"]);
    expect(pi.calls.map((c) => c.title)).toEqual(["B"]);
    expect(result.results.map((r) => r.status)).toEqual(["done", "done", "failed"]);
    expect(result.results[2]?.failure?.message).toContain(
      'no acp harness "missing" configured',
    );
  });
});
