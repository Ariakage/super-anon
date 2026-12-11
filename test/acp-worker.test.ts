import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createAcpWorkerRunner } from "../src/runtime/acp/index.ts";
import type {
  AcpPermissionRequestInfo,
  AcpWorkerDeps,
} from "../src/runtime/acp/index.ts";
import type {
  RouterEventInput,
  RouterEventSink,
} from "../src/runtime/router/index.ts";
import { WorkerDispatcher } from "../src/runtime/workers/index.ts";
import type {
  WorkerRunner,
  WorkerRunnerOutcome,
  WorkerWorkItem,
} from "../src/runtime/workers/index.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");

function depsFor(mode: string, extra?: Partial<AcpWorkerDeps>): AcpWorkerDeps {
  return {
    command: [process.execPath, FIXTURE],
    env: { FAKE_ACP_MODE: mode },
    ...extra,
  };
}

function acpItem(task = "Say hello"): WorkerWorkItem {
  return {
    id: "w-1",
    title: "ACP task",
    task,
    taskType: "general",
    kind: "acp",
    status: "queued",
  };
}

async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`did not settle within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function runCollecting(
  deps: AcpWorkerDeps,
  item: WorkerWorkItem,
  signal?: AbortSignal,
): Promise<{ outcome: WorkerRunnerOutcome; outputs: string[] }> {
  const runner = createAcpWorkerRunner(deps);
  const outputs: string[] = [];
  const outcome = await runner.run(item, {
    signal: signal ?? new AbortController().signal,
    onOutput: (text) => {
      outputs.push(text);
    },
  });
  return { outcome, outputs };
}

describe("ACP worker runner", () => {
  test("default mode completes with accumulated text and streamed chunks", async () => {
    const { outcome, outputs } = await runCollecting(depsFor("default"), acpItem());
    expect(outcome.status).toBe("completed");
    if (outcome.status === "completed") {
      expect(outcome.report.summary).toBe("hello from fake");
      expect(outcome.report.artifacts).toEqual([]);
      expect(outcome.report.errors).toEqual([]);
    }
    expect(outputs).toEqual(["hello ", "from fake"]);
  });

  test("tool mode announces the tool call once on output", async () => {
    const { outcome, outputs } = await runCollecting(depsFor("tool"), acpItem());
    expect(outcome.status).toBe("completed");
    if (outcome.status === "completed") {
      expect(outcome.report.summary).toBe("ok");
    }
    expect(outputs.join("")).toContain("[tool] Reading file");
  });

  test("permission requests are denied by default", async () => {
    const { outcome } = await runCollecting(depsFor("permission"), acpItem());
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.failure.kind).toBe("error");
      expect(outcome.failure.message).toContain("cancelled");
    }
  });

  test("an allow policy selects the allow-once option", async () => {
    let seen: AcpPermissionRequestInfo | undefined;
    const { outcome } = await runCollecting(
      depsFor("permission", {
        permissionPolicy: (info) => {
          seen = info;
          return "allow";
        },
      }),
      acpItem(),
    );
    expect(outcome.status).toBe("completed");
    if (outcome.status === "completed") {
      expect(outcome.report.summary).toBe("done");
    }
    expect(seen?.sessionId).toBe("fake-session");
    expect(seen?.toolCallId).toBe("t1");
    expect(seen?.title).toBe("Run echo");
    expect(seen?.options.map((option) => option.kind)).toContain("allow_once");
  });

  test("a harness exiting mid-prompt fails as abnormal_exit with its code", async () => {
    const { outcome } = await runCollecting(depsFor("exit"), acpItem());
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.failure.kind).toBe("abnormal_exit");
      expect(outcome.failure.message).toContain("(code 3)");
    }
  });

  test("a missing harness binary fails as error without throwing", async () => {
    const runner = createAcpWorkerRunner({
      command: ["/definitely/not/a/real/acp-binary-xyz"],
    });
    const outcome = await runner.run(acpItem(), {
      signal: new AbortController().signal,
      onOutput: () => undefined,
    });
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.failure.kind).toBe("error");
      expect(outcome.failure.message).toContain("/definitely/not/a/real/acp-binary-xyz");
    }
  });

  test("abort settles a hanging harness as cancelled and kills the process", async () => {
    const runner = createAcpWorkerRunner(depsFor("hang"));
    const controller = new AbortController();
    const running = runner.run(acpItem(), {
      signal: controller.signal,
      onOutput: () => undefined,
    });
    await Bun.sleep(250);
    controller.abort();
    // Pinned mapping: an abort is a cancellation, never a hang. The
    // runner settles only after cleanup has terminated and awaited
    // the harness process, so settling here also proves the fake
    // agent process is gone.
    const outcome = await settleWithin(running, 3000);
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.failure.kind).toBe("error");
      expect(outcome.failure.message).toContain("cancelled");
    }
  });

  test("invalid construction is a programmer error", () => {
    expect(() => createAcpWorkerRunner({ command: [] })).toThrow(TypeError);
  });
});

describe("ACP worker through the dispatcher", () => {
  test("dispatches an acp subtask and carries the runner harness on events", async () => {
    const events: RouterEventInput[] = [];
    const sink: RouterEventSink = {
      publish(event: RouterEventInput): void {
        events.push(event);
      },
    };
    const nativeStub: WorkerRunner = {
      kind: "native",
      run: async () => ({
        status: "completed",
        report: { summary: "unused", artifacts: [], errors: [] },
      }),
    };
    const acpRunner = createAcpWorkerRunner(
      depsFor("default", { harness: "fake-acp" }),
    );
    expect(acpRunner.harness).toBe("fake-acp");

    const dispatcher = new WorkerDispatcher({
      runners: { native: nativeStub, acp: acpRunner },
      sink,
    });
    const result = await dispatcher.dispatch([
      { title: "ACP subtask", task: "Say hello", kind: "acp" },
    ]);

    expect(result.results).toHaveLength(1);
    expect(result.results[0]?.status).toBe("done");
    expect(result.results[0]?.report?.summary).toBe("hello from fake");
    expect(result.summary).toContain("Completed 1/1 workers.");

    const queued = events.filter((event) => event.type === "worker.queued");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.worker).toEqual({ kind: "acp", harness: "fake-acp" });

    const completed = events.filter((event) => event.type === "worker.completed");
    expect(completed).toHaveLength(1);
  });
});
