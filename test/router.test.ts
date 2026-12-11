import { describe, expect, test } from "bun:test";
import {
  createFakeModelClient,
  ModelAccessError,
} from "../src/runtime/model-access/index.ts";
import type {
  ModelClient,
  ModelEndpoint,
  ModelEvent,
} from "../src/runtime/model-access/index.ts";
import {
  createNoopMemoryHooks,
  RouterLoop,
} from "../src/runtime/router/index.ts";
import type {
  RouterDeps,
  RouterEventInput,
  RouterEventSink,
} from "../src/runtime/router/index.ts";
import { ToolRegistry } from "../src/runtime/tools/index.ts";
import type { MemoryHookEntry } from "../src/runtime/router/index.ts";

const endpoint: ModelEndpoint = {
  baseUrl: "https://example.invalid",
  apiKey: "test-key",
  protocol: "openai-chat",
};

const fixedNow = (): Date => new Date("2026-12-11T12:00:00.000Z");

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

function makeDeps(
  overrides: Partial<RouterDeps> & { sink: RouterEventSink },
): RouterDeps {
  return {
    modelClient: overrides.modelClient ?? createFakeModelClient(() => []),
    endpoint,
    model: "fake-model",
    toolRegistry: overrides.toolRegistry ?? new ToolRegistry(),
    sink: overrides.sink,
    now: fixedNow,
    ...(overrides.maxTurns !== undefined ? { maxTurns: overrides.maxTurns } : {}),
    ...(overrides.modelTimeoutMs !== undefined
      ? { modelTimeoutMs: overrides.modelTimeoutMs }
      : {}),
    ...(overrides.memoryHooks !== undefined
      ? { memoryHooks: overrides.memoryHooks }
      : {}),
    ...(overrides.onHookError !== undefined
      ? { onHookError: overrides.onHookError }
      : {}),
    ...(overrides.promptParts !== undefined
      ? { promptParts: overrides.promptParts }
      : {}),
    ...(overrides.endpoint !== undefined ? { endpoint: overrides.endpoint } : {}),
    ...(overrides.model !== undefined ? { model: overrides.model } : {}),
  };
}

function textClient(chunks: readonly string[]): ModelClient {
  return createFakeModelClient(() => [
    ...chunks.map((text): ModelEvent => ({ type: "text_delta", text })),
    { type: "done", finishReason: "stop" },
  ]);
}

describe("RouterLoop", () => {
  test("text-only single turn completes and publishes deltas and completion", async () => {
    const { events, sink } = collectingSink();
    const router = new RouterLoop(
      makeDeps({ sink, modelClient: textClient(["Hel", "lo"]) }),
    );

    const result = await router.run({ sessionId: "s1", userText: "hi" });

    expect(result).toEqual({
      status: "completed",
      text: "Hello",
      turns: 1,
      toolCalls: 0,
    });
    expect(events).toEqual([
      { type: "assistant.delta", text: "Hel" },
      { type: "assistant.delta", text: "lo" },
      { type: "assistant.completed", text: "Hello", finishReason: "stop" },
    ]);
  });

  test("tool loop executes the tool once and feeds its result back", async () => {
    const { events, sink } = collectingSink();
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
    const seenToolSpecs: string[] = [];
    const seenAssistantHistory: string[] = [];
    const seenToolNames: (string | undefined)[] = [];
    const modelClient = createFakeModelClient((_endpoint, request) => {
      seenToolSpecs.push(
        ...(request.tools ?? []).map((tool) => `${tool.name}:${JSON.stringify(tool.parameters)}`),
      );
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
      seenAssistantHistory.push(JSON.stringify(assistantMessage?.toolCalls ?? []));
      return [
        { type: "text_delta", text: "done: ping" },
        { type: "done", finishReason: "stop" },
      ] satisfies ModelEvent[];
    });

    const router = new RouterLoop(makeDeps({ sink, modelClient, toolRegistry: registry }));
    const result = await router.run({ sessionId: "s1", userText: "echo ping" });

    expect(result).toEqual({
      status: "completed",
      text: "done: ping",
      turns: 2,
      toolCalls: 1,
    });
    expect(handledArgs).toEqual([{ text: "ping" }]);
    expect(seenToolContents).toEqual(['{"echoed":"ping"}']);
    expect(seenToolNames).toEqual(["echo"]);
    expect(seenAssistantHistory).toEqual([
      JSON.stringify([{ id: "c1", name: "echo", arguments: { text: "ping" } }]),
    ]);
    expect(seenToolSpecs[0]).toContain("echo:");
    expect(events).toContainEqual({
      type: "router.decision",
      decision: { summary: "Calling tools: echo", subtasks: [] },
    });
    expect(events).toContainEqual({
      type: "assistant.completed",
      text: "done: ping",
      finishReason: "stop",
    });
  });

  test("budget exhausted after tool calls fails without assistant.completed", async () => {
    const { events, sink } = collectingSink();
    const registry = new ToolRegistry();
    registry.registerTool(
      {
        name: "noop",
        inputSchema: { type: "object", properties: {} },
      },
      () => "ok",
    );
    const modelClient = createFakeModelClient(() => [
      { type: "tool_call", call: { id: "c1", name: "noop", arguments: {} } },
      { type: "done", finishReason: "tool_calls" },
    ] satisfies ModelEvent[]);

    const router = new RouterLoop(
      makeDeps({ sink, modelClient, toolRegistry: registry, maxTurns: 1 }),
    );
    const result = await router.run({ sessionId: "s1", userText: "loop forever" });

    expect(result.status).toBe("failed");
    expect(result.error).toContain("Router exceeded maxTurns (1)");
    expect(result.turns).toBe(1);
    expect(result.toolCalls).toBe(1);
    expect(events.some((event) => event.type === "assistant.completed")).toBe(false);
    expect(events.some((event) => event.type === "router.decision")).toBe(true);
  });

  test("pre-aborted signal cancels without calling the model", async () => {
    const { events, sink } = collectingSink();
    let modelCalls = 0;
    const modelClient = createFakeModelClient(() => {
      modelCalls += 1;
      return [{ type: "done", finishReason: "stop" }] satisfies ModelEvent[];
    });
    const controller = new AbortController();
    controller.abort();

    const router = new RouterLoop(makeDeps({ sink, modelClient }));
    const result = await router.run({
      sessionId: "s1",
      userText: "never sent",
      signal: controller.signal,
    });

    expect(result).toEqual({ status: "cancelled", text: "", turns: 0, toolCalls: 0 });
    expect(modelCalls).toBe(0);
    expect(events).toEqual([]);
  });

  test("abort mid-stream cancels with the partial turn text", async () => {
    const { sink } = collectingSink();
    const controller = new AbortController();
    const modelClient: ModelClient = {
      async *stream(): AsyncGenerator<ModelEvent> {
        yield { type: "text_delta", text: "par" };
        controller.abort();
        throw new Error("stream aborted");
      },
    };

    const router = new RouterLoop(makeDeps({ sink, modelClient }));
    const result = await router.run({
      sessionId: "s1",
      userText: "hi",
      signal: controller.signal,
    });

    expect(result.status).toBe("cancelled");
    expect(result.text).toBe("par");
    expect(result.turns).toBe(1);
  });

  test("model failure returns a failed result instead of throwing", async () => {
    const { sink } = collectingSink();
    const modelClient = createFakeModelClient(() => {
      throw new ModelAccessError("http", "upstream exploded", { status: 502 });
    });

    const router = new RouterLoop(makeDeps({ sink, modelClient }));
    const result = await router.run({ sessionId: "s1", userText: "hi" });

    expect(result.status).toBe("failed");
    expect(result.error).toContain("upstream exploded");
    expect(result.turns).toBe(1);
  });

  test("memory hooks: recall reaches the model request and entries are recorded", async () => {
    const { sink } = collectingSink();
    const recorded: MemoryHookEntry[] = [];
    const seenMessages: string[] = [];

    const modelClient = createFakeModelClient((_endpoint, request) => {
      for (const message of request.messages) {
        seenMessages.push(`${message.role}:${message.content}`);
      }
      return [
        { type: "text_delta", text: "answer" },
        { type: "done", finishReason: "stop" },
      ] satisfies ModelEvent[];
    });

    const router = new RouterLoop(
      makeDeps({
        sink,
        modelClient,
        memoryHooks: {
          recall: () => ["fact one", "fact two"],
          record: (entry) => {
            recorded.push(entry);
          },
        },
      }),
    );
    const result = await router.run({ sessionId: "s1", userText: "what do you recall?" });

    expect(result.status).toBe("completed");
    expect(seenMessages.some((line) => line.includes("## Recalled memory"))).toBe(true);
    expect(seenMessages.some((line) => line.includes("fact one"))).toBe(true);
    expect(recorded).toEqual([
      { sessionId: "s1", role: "user", content: "what do you recall?" },
      { sessionId: "s1", role: "assistant", content: "answer" },
    ]);
  });

  test("throwing recall still completes and reports via onHookError", async () => {
    const { sink } = collectingSink();
    const hookErrors: unknown[] = [];

    const router = new RouterLoop(
      makeDeps({
        sink,
        modelClient: textClient(["fine"]),
        memoryHooks: {
          recall: () => {
            throw new Error("recall boom");
          },
        },
        onHookError: (error) => {
          hookErrors.push(error);
        },
      }),
    );
    const result = await router.run({ sessionId: "s1", userText: "hi" });

    expect(result.status).toBe("completed");
    expect(result.text).toBe("fine");
    expect(hookErrors).toHaveLength(1);
    const [firstError] = hookErrors;
    expect(firstError).toBeInstanceOf(Error);
    if (firstError instanceof Error) {
      expect(firstError.message).toBe("recall boom");
    }
  });

  test("noop memory hooks are empty and the run completes", async () => {
    expect(createNoopMemoryHooks()).toEqual({});
    const { sink } = collectingSink();
    const router = new RouterLoop(
      makeDeps({
        sink,
        modelClient: textClient(["ok"]),
        memoryHooks: createNoopMemoryHooks(),
      }),
    );
    const result = await router.run({ sessionId: "s1", userText: "hi" });
    expect(result.status).toBe("completed");
  });

  test("auto-summarization compresses older turns, publishes a decision, and records a session summary", async () => {
    const { events, sink } = collectingSink();
    const registry = new ToolRegistry();
    registry.registerTool(
      {
        name: "noop",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      () => "tool-result-text",
    );
    const recorded: MemoryHookEntry[] = [];
    const requests: string[][] = [];
    const modelClient = createFakeModelClient((_endpoint, request) => {
      const texts = request.messages.map((m) => m.content);
      requests.push(texts);
      const joined = texts.join("\n");
      if (joined.includes("Summarize the following conversation")) {
        return [
          { type: "text_delta", text: "User asked about Aurora; tool ping returned." },
          { type: "done", finishReason: "stop" },
        ] satisfies ModelEvent[];
      }
      if (joined.includes("Context summary (earlier conversation):")) {
        return [
          { type: "text_delta", text: "final answer" },
          { type: "done", finishReason: "stop" },
        ] satisfies ModelEvent[];
      }
      const toolCount = request.messages.filter((m) => m.role === "tool").length;
      return [
        {
          type: "tool_call",
          call: { id: `c${toolCount + 1}`, name: "noop", arguments: {} },
        },
        { type: "done", finishReason: "tool_calls" },
      ] satisfies ModelEvent[];
    });
    const deps = {
      ...makeDeps({
        sink,
        modelClient,
        toolRegistry: registry,
        memoryHooks: {
          record: (entry: MemoryHookEntry) => {
            recorded.push(entry);
          },
        },
      }),
      summarizeContext: { maxEstimatedTokens: 5, keepRecentMessages: 2 },
    };
    const router = new RouterLoop(deps);
    const result = await router.run({
      sessionId: "s1",
      userText: "please investigate Aurora thoroughly and report back everything",
    });

    expect(result.status).toBe("completed");
    expect(result.text).toBe("final answer");
    // The summarizer ran exactly once, between the tool turns.
    const summarizerCalls = requests.filter((texts) =>
      texts.some((t) => t.includes("Summarize the following conversation")),
    );
    expect(summarizerCalls).toHaveLength(1);
    expect(summarizerCalls[0]?.join("\n")).toContain("investigate Aurora");
    // The final router request carries the summary system message and
    // only the recent tool result — older turns are gone.
    const finalSystem = requests[requests.length - 1] ?? [];
    expect(finalSystem.some((t) => t.includes("Context summary (earlier conversation):"))).toBe(true);
    expect(finalSystem.some((t) => t.includes("User asked about Aurora"))).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "router.decision" &&
          e.decision.summary === "Summarized 3 earlier messages",
      ),
    ).toBe(true);
    expect(
      recorded.some((entry) => entry.content.startsWith("Session summary:")),
    ).toBe(true);
  });

  test("invalid model or maxTurns is a TypeError at construction", () => {
    const { sink } = collectingSink();
    expect(() => new RouterLoop(makeDeps({ sink, model: "" }))).toThrow(TypeError);
    expect(() => new RouterLoop(makeDeps({ sink, model: "  " }))).toThrow(TypeError);
    expect(() => new RouterLoop(makeDeps({ sink, maxTurns: 0 }))).toThrow(TypeError);
    expect(() => new RouterLoop(makeDeps({ sink, maxTurns: 1.5 }))).toThrow(TypeError);
  });
});
