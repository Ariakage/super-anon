import { describe, expect, test } from "bun:test";
import { assemblePrompt } from "../src/prompts/index.ts";
import type { WorkerWorkItem } from "../src/runtime/workers/index.ts";
import {
  createNativeWorkerRunner,
} from "../src/runtime/workers/index.ts";
import type { NativeWorkerDeps } from "../src/runtime/workers/index.ts";
import {
  createFakeModelClient,
  ModelAccessError,
} from "../src/runtime/model-access/index.ts";
import type {
  ModelClient,
  ModelEndpoint,
  ModelEvent,
  ModelRequest,
} from "../src/runtime/model-access/index.ts";
import { ToolRegistry } from "../src/runtime/tools/index.ts";

const endpoint: ModelEndpoint = {
  baseUrl: "https://example.invalid",
  apiKey: "test-key",
  protocol: "openai-chat",
};

const fixedNow = (): Date => new Date("2026-12-11T12:00:00.000Z");

function makeItem(overrides: Partial<WorkerWorkItem> = {}): WorkerWorkItem {
  return {
    id: "w-1",
    title: "Say hello",
    task: "Say hello",
    taskType: "general",
    kind: "native",
    modelId: "model-a",
    status: "running",
    ...overrides,
  };
}

function makeContext(signal?: AbortSignal): {
  signal: AbortSignal;
  outputs: string[];
  onOutput(text: string): void;
} {
  const outputs: string[] = [];
  return {
    signal: signal ?? new AbortController().signal,
    outputs,
    onOutput(text: string): void {
      outputs.push(text);
    },
  };
}

function makeRunner(overrides: Partial<NativeWorkerDeps> = {}): {
  runner: ReturnType<typeof createNativeWorkerRunner>;
  resolvedModelIds: string[];
} {
  const resolvedModelIds: string[] = [];
  const runner = createNativeWorkerRunner({
    modelClient:
      overrides.modelClient ??
      createFakeModelClient(() => [
        { type: "text_delta", text: "done" },
        { type: "done", finishReason: "stop" },
      ]),
    resolveEndpoint:
      overrides.resolveEndpoint ??
      ((modelId: string): ModelEndpoint => {
        resolvedModelIds.push(modelId);
        return endpoint;
      }),
    ...(overrides.toolRegistry !== undefined
      ? { toolRegistry: overrides.toolRegistry }
      : {}),
    ...(overrides.maxTurns !== undefined ? { maxTurns: overrides.maxTurns } : {}),
    ...(overrides.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
    now: fixedNow,
    ...(overrides.promptParts !== undefined ? { promptParts: overrides.promptParts } : {}),
  });
  return { runner, resolvedModelIds };
}

describe("createNativeWorkerRunner", () => {
  test("text-only run completes with the final text as the report summary and forwards output", async () => {
    const requests: ModelRequest[] = [];
    const modelClient = createFakeModelClient((_endpoint, request) => {
      requests.push(request);
      return [
        { type: "text_delta", text: "Hel" },
        { type: "text_delta", text: "lo" },
        { type: "done", finishReason: "stop" },
      ] satisfies ModelEvent[];
    });
    const { runner, resolvedModelIds } = makeRunner({ modelClient });
    const context = makeContext();

    const outcome = await runner.run(makeItem(), context);

    expect(outcome).toEqual({
      status: "completed",
      report: { summary: "Hello", artifacts: [], errors: [] },
    });
    expect(context.outputs).toEqual(["Hel", "lo"]);
    expect(resolvedModelIds).toEqual(["model-a"]);
    expect(runner.kind).toBe("native");

    // Isolated context: only the assembled worker system prompt and
    // this item's task, with the picked model.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.model).toBe("model-a");
    expect(requests[0]?.messages).toHaveLength(2);
    const [system, user] = requests[0]?.messages ?? [];
    expect(system?.role).toBe("system");
    expect(user).toEqual({ role: "user", content: "Say hello" });
    const expectedSystem = assemblePrompt({
      role: "worker",
      now: fixedNow(),
      workItemState: "Work item w-1: Say hello\nTask: Say hello",
    }).text;
    expect(system?.content).toBe(expectedSystem);
  });

  test("tool loop executes through the registry and feeds results back into history", async () => {
    const handledArgs: unknown[] = [];
    const registry = new ToolRegistry();
    registry.registerTool(
      {
        name: "echo",
        description: "Echoes text back",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
      },
      (args) => {
        handledArgs.push(args);
        return { echoed: args["text"] };
      },
    );

    const seenToolContents: string[] = [];
    const seenToolNames: (string | undefined)[] = [];
    const seenAssistantToolCalls: string[] = [];
    const seenToolSpecs: string[] = [];
    const modelClient = createFakeModelClient((_endpoint, request) => {
      seenToolSpecs.push(...(request.tools ?? []).map((tool) => tool.name));
      const toolMessage = request.messages.find((message) => message.role === "tool");
      if (toolMessage === undefined) {
        return [
          {
            type: "tool_call",
            call: { id: "c1", name: "echo", arguments: { text: "ping" } },
          },
          { type: "done", finishReason: "tool_calls" },
        ] satisfies ModelEvent[];
      }
      seenToolContents.push(toolMessage.content);
      seenToolNames.push(toolMessage.toolName);
      const assistantMessage = request.messages.find((message) => message.role === "assistant");
      seenAssistantToolCalls.push(JSON.stringify(assistantMessage?.toolCalls ?? []));
      return [
        { type: "text_delta", text: "done: ping" },
        { type: "done", finishReason: "stop" },
      ] satisfies ModelEvent[];
    });

    const { runner } = makeRunner({ modelClient, toolRegistry: registry });
    const context = makeContext();
    const outcome = await runner.run(makeItem(), context);

    expect(outcome).toEqual({
      status: "completed",
      report: { summary: "done: ping", artifacts: [], errors: [] },
    });
    expect(handledArgs).toEqual([{ text: "ping" }]);
    expect(seenToolContents).toEqual(['{"echoed":"ping"}']);
    expect(seenToolNames).toEqual(["echo"]);
    expect(seenAssistantToolCalls).toEqual([
      JSON.stringify([{ id: "c1", name: "echo", arguments: { text: "ping" } }]),
    ]);
    expect(seenToolSpecs).toContain("echo");
    expect(context.outputs).toEqual(["done: ping"]);
  });

  test("exceeding maxTurns with tool calls pending fails with kind turn_limit and partial output", async () => {
    const registry = new ToolRegistry();
    registry.registerTool(
      {
        name: "noop",
        inputSchema: { type: "object", properties: {} },
      },
      () => "ok",
    );
    const modelClient = createFakeModelClient(() => [
      { type: "text_delta", text: "working " },
      { type: "tool_call", call: { id: "c1", name: "noop", arguments: {} } },
      { type: "done", finishReason: "tool_calls" },
    ] satisfies ModelEvent[]);

    const { runner } = makeRunner({ modelClient, toolRegistry: registry, maxTurns: 1 });
    const outcome = await runner.run(makeItem(), makeContext());

    expect(outcome).toEqual({
      status: "failed",
      failure: {
        kind: "turn_limit",
        message: "Native worker exceeded maxTurns (1)",
        partialOutput: "working ",
      },
    });
  });

  test("endpoint resolver throwing fails with kind error and never calls the model", async () => {
    let modelCalls = 0;
    const modelClient = createFakeModelClient(() => {
      modelCalls += 1;
      return [{ type: "done", finishReason: "stop" }] satisfies ModelEvent[];
    });
    const { runner } = makeRunner({
      modelClient,
      resolveEndpoint: () => {
        throw new Error("no endpoint for model-a");
      },
    });

    const outcome = await runner.run(makeItem(), makeContext());

    expect(outcome).toEqual({
      status: "failed",
      failure: { kind: "error", message: "no endpoint for model-a" },
    });
    expect(modelCalls).toBe(0);
  });

  test("model failure returns a failed outcome instead of throwing, keeping partial output", async () => {
    const modelClient: ModelClient = {
      async *stream(): AsyncGenerator<ModelEvent> {
        yield { type: "text_delta", text: "par" };
        throw new ModelAccessError("http", "upstream exploded", { status: 502 });
      },
    };
    const { runner } = makeRunner({ modelClient });

    const outcome = await runner.run(makeItem(), makeContext());

    expect(outcome).toEqual({
      status: "failed",
      failure: {
        kind: "error",
        message: "upstream exploded",
        partialOutput: "par",
      },
    });
  });

  test("missing modelId fails with kind error without resolving or calling the model", async () => {
    let modelCalls = 0;
    const modelClient = createFakeModelClient(() => {
      modelCalls += 1;
      return [{ type: "done", finishReason: "stop" }] satisfies ModelEvent[];
    });
    const { runner, resolvedModelIds } = makeRunner({ modelClient });
    const item: WorkerWorkItem = {
      id: "w-9",
      title: "No model",
      task: "Do something",
      taskType: "general",
      kind: "native",
      status: "running",
    };

    const outcome = await runner.run(item, makeContext());

    expect(outcome).toEqual({
      status: "failed",
      failure: { kind: "error", message: "native worker has no modelId" },
    });
    expect(resolvedModelIds).toEqual([]);
    expect(modelCalls).toBe(0);
  });

  test("a model tool call with no tool registry fails with kind error", async () => {
    const modelClient = createFakeModelClient(() => [
      { type: "text_delta", text: "calling" },
      { type: "tool_call", call: { id: "c1", name: "echo", arguments: { text: "ping" } } },
      { type: "done", finishReason: "tool_calls" },
    ] satisfies ModelEvent[]);
    const { runner } = makeRunner({ modelClient });

    const outcome = await runner.run(makeItem(), makeContext());

    expect(outcome).toEqual({
      status: "failed",
      failure: {
        kind: "error",
        message: "native worker has no tool registry",
        partialOutput: "calling",
      },
    });
  });

  test("the runner's own timeout fails with kind timeout and partial output", async () => {
    const modelClient: ModelClient = {
      async *stream(
        _endpoint: ModelEndpoint,
        _request: ModelRequest,
        options?: { signal?: AbortSignal },
      ): AsyncGenerator<ModelEvent> {
        yield { type: "text_delta", text: "part" };
        const signal = options?.signal;
        if (signal === undefined) {
          throw new Error("expected a signal");
        }
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new ModelAccessError("aborted", "aborted")),
            { once: true },
          );
        });
      },
    };
    const { runner } = makeRunner({ modelClient, timeoutMs: 20 });

    const outcome = await runner.run(makeItem(), makeContext());

    expect(outcome).toEqual({
      status: "failed",
      failure: {
        kind: "timeout",
        message: "Native worker timed out after 20ms",
        partialOutput: "part",
      },
    });
  });

  test("a caller abort fails with kind error and an abort message", async () => {
    const controller = new AbortController();
    const modelClient: ModelClient = {
      async *stream(
        _endpoint: ModelEndpoint,
        _request: ModelRequest,
        options?: { signal?: AbortSignal },
      ): AsyncGenerator<ModelEvent> {
        yield { type: "text_delta", text: "part" };
        controller.abort();
        const signal = options?.signal;
        if (signal === undefined) {
          throw new Error("expected a signal");
        }
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new ModelAccessError("aborted", "aborted")),
            { once: true },
          );
        });
      },
    };
    const { runner } = makeRunner({ modelClient });
    const context = makeContext(controller.signal);

    const outcome = await runner.run(makeItem(), context);

    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.failure.kind).toBe("error");
      expect(outcome.failure.message).toContain("aborted");
      expect(outcome.failure.partialOutput).toBe("part");
    }
  });

  test("invalid maxTurns or timeoutMs is a TypeError at construction", () => {
    const modelClient = createFakeModelClient(() => []);
    expect(() =>
      createNativeWorkerRunner({
        modelClient,
        resolveEndpoint: () => endpoint,
        maxTurns: 0,
      }),
    ).toThrow(TypeError);
    expect(() =>
      createNativeWorkerRunner({
        modelClient,
        resolveEndpoint: () => endpoint,
        timeoutMs: 0,
      }),
    ).toThrow(TypeError);
  });
});
