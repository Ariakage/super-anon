import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFakeModelClient,
  openMemoryStore,
  SessionService,
  type ModelClient,
  type ModelEvent,
  type ModelRegistry,
  type ProviderConfig,
  type RouterEventInput,
  type WorkerRunner,
} from "../src/runtime/index.ts";
import {
  acpRunnerFromConfig,
  createComposedSessionRunner,
  createModelAdmin,
} from "../src/server/index.ts";
import type { WorkerWorkItem } from "../src/runtime/index.ts";

const providerConfig: ProviderConfig = {
  endpoints: [
    {
      name: "test",
      baseUrl: "https://provider.test/v1",
      apiKey: "test-key",
      protocol: "openai-chat",
      models: ["router-model", "worker-model", "cheap-model"],
    },
  ],
};

const modelRegistry: ModelRegistry = {
  models: [
    { id: "router-model", benchmarks: { reasoning: 50 } },
    { id: "worker-model", benchmarks: { coding: 95, reasoning: 80 } },
    { id: "cheap-model", benchmarks: { coding: 10 } },
  ],
};

function fakeRouterClient(seenToolContents: string[]): ModelClient {
  return createFakeModelClient((_endpoint, request) => {
    const toolMessage = request.messages.find((message) => message.role === "tool");
    if (toolMessage === undefined) {
      return [
        {
          type: "tool_call",
          call: {
            id: "dispatch-1",
            name: "dispatch_workers",
            arguments: {
              subtasks: [
                { title: "Research", task: "Find the thing", taskType: "coding" },
              ],
            },
          },
        },
        { type: "done", finishReason: "tool_calls" },
      ] satisfies ModelEvent[];
    }
    seenToolContents.push(toolMessage.content);
    return [
      { type: "text_delta", text: "final answer" },
      { type: "done", finishReason: "stop" },
    ] satisfies ModelEvent[];
  });
}

function stubNativeRunner(seenModelIds: (string | undefined)[]): WorkerRunner {
  return {
    kind: "native",
    run: async (item) => {
      seenModelIds.push(item.modelId);
      return {
        status: "completed",
        report: {
          summary: `did "${item.task}" on ${item.modelId ?? "no model"}`,
          artifacts: [],
          errors: [],
        },
      };
    },
  };
}

describe("createComposedSessionRunner", () => {
  test("router dispatches via the selector picker to a native worker end to end", async () => {
    const seenToolContents: string[] = [];
    const seenModelIds: (string | undefined)[] = [];
    const events: RouterEventInput[] = [];
    const runner = createComposedSessionRunner({
      modelClient: fakeRouterClient(seenToolContents),
      providerConfig,
      modelRegistry,
      routerModelId: "router-model",
      nativeRunner: stubNativeRunner(seenModelIds),
    });

    const result = await runner({
      sessionId: "s1",
      userText: "research the thing",
      sink: {
        publish: (event) => {
          events.push(event);
        },
      },
    });

    expect(result.status).toBe("completed");
    expect(result.text).toBe("final answer");
    // The selector picker chose the top coding model for the subtask.
    expect(seenModelIds).toEqual(["worker-model"]);
    const selection = events.find((event) => event.type === "model.selection");
    expect(selection?.type).toBe("model.selection");
    if (selection?.type === "model.selection") {
      expect(selection.selection.pick).toBe("worker-model");
      expect(selection.selection.taskType).toBe("coding");
    }
    expect(events.map((event) => event.type)).toContain("worker.completed");
    // The combined worker report reached the Router as the tool result.
    expect(seenToolContents).toHaveLength(1);
    expect(seenToolContents[0]).toContain("Completed 1/1 workers.");
    expect(seenToolContents[0]).toContain("[done] Research (worker-model): did");
    expect(seenToolContents[0]).toContain("on worker-model");
  });

  test("selection is published before the worker is queued", async () => {
    const types: string[] = [];
    const runner = createComposedSessionRunner({
      modelClient: fakeRouterClient([]),
      providerConfig,
      modelRegistry,
      routerModelId: "router-model",
      nativeRunner: stubNativeRunner([]),
    });
    await runner({
      sessionId: "s1",
      userText: "research",
      sink: {
        publish: (event) => {
          types.push(event.type);
        },
      },
    });
    expect(types.indexOf("model.selection")).toBeLessThan(types.indexOf("worker.queued"));
    expect(types.indexOf("worker.queued")).toBeLessThan(types.indexOf("worker.started"));
    expect(types.indexOf("worker.started")).toBeLessThan(
      types.indexOf("worker.completed"),
    );
  });

  test("without a router model the run fails honestly and publishes nothing", async () => {
    const events: RouterEventInput[] = [];
    const runner = createComposedSessionRunner({ providerConfig, modelRegistry });
    const result = await runner({
      sessionId: "s1",
      userText: "hello",
      sink: {
        publish: (event) => {
          events.push(event);
        },
      },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("ANON_ROUTER_MODEL");
    expect(events).toEqual([]);
  });

  test("a router model with no endpoint fails with a clear error", async () => {
    const runner = createComposedSessionRunner({
      providerConfig: { endpoints: [] },
      routerModelId: "ghost-model",
    });
    const result = await runner({
      sessionId: "s1",
      userText: "hello",
      sink: { publish: () => {} },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain('no endpoint configured for model "ghost-model"');
  });

  test("through SessionService, worker and assistant events arrive in order", async () => {
    const runner = createComposedSessionRunner({
      modelClient: fakeRouterClient([]),
      providerConfig,
      modelRegistry,
      routerModelId: "router-model",
      nativeRunner: stubNativeRunner([]),
    });
    const service = new SessionService({ runner });
    const created = await service.createSession({ title: "composed" });
    const sessionId = created.session.id;
    const seenTypes: string[] = [];
    service.subscribe(sessionId, (event) => {
      seenTypes.push(event.type);
    });
    await service.sendMessage(sessionId, { content: "research the thing" });
    expect(seenTypes).toContain("model.selection");
    expect(seenTypes).toContain("worker.completed");
    expect(seenTypes[seenTypes.length - 1]).toBe("assistant.completed");
    const state = await service.getSessionState(sessionId);
    expect(state.busy).toBe(false);
    expect(state.activeWorkItemIds).toEqual([]);
  });

  test("memory recorded in one run is recalled into the next run's system prompt", async () => {
    const store = openMemoryStore(":memory:");
    try {
      const seenSystems: string[] = [];
      const modelClient = createFakeModelClient((_endpoint, request) => {
        const systemText = request.messages
          .filter((message) => message.role === "system")
          .map((message) => message.content)
          .join("\n");
        seenSystems.push(systemText);
        const userText =
          request.messages.find((message) => message.role === "user")?.content ?? "";
        const reply = userText.includes("Aurora") ? "noted" : "answer";
        return [
          { type: "text_delta", text: reply },
          { type: "done", finishReason: "stop" },
        ] satisfies ModelEvent[];
      });
      const runner = createComposedSessionRunner({
        modelClient,
        providerConfig,
        modelRegistry,
        routerModelId: "router-model",
        memoryStore: store,
      });
      const sink = { publish: () => {} };
      const first = await runner({
        sessionId: "s1",
        userText: "my project is Aurora",
        sink,
      });
      expect(first.status).toBe("completed");
      const second = await runner({
        sessionId: "s1",
        userText: "what is my project",
        sink,
      });
      expect(second.status).toBe("completed");
      expect(seenSystems[1]).toContain("Aurora");
      expect(seenSystems[1]).toContain("## Recalled memory");
    } finally {
      store.close();
    }
  });

  test("router can call memory_search and see Markdown results from the store", async () => {
    const store = openMemoryStore(":memory:");
    try {
      store.record({
        sessionId: "old-session",
        role: "user",
        content: "Aurora launch moved to Friday",
      });
      const seenToolContents: string[] = [];
      const modelClient = createFakeModelClient((_endpoint, request) => {
        const toolMessage = request.messages.find((m) => m.role === "tool");
        if (toolMessage === undefined) {
          return [
            {
              type: "tool_call",
              call: {
                id: "search-1",
                name: "memory_search",
                arguments: { query: "Aurora launch" },
              },
            },
            { type: "done", finishReason: "tool_calls" },
          ] satisfies ModelEvent[];
        }
        seenToolContents.push(toolMessage.content);
        return [
          { type: "text_delta", text: "found it" },
          { type: "done", finishReason: "stop" },
        ] satisfies ModelEvent[];
      });
      const runner = createComposedSessionRunner({
        modelClient,
        providerConfig,
        modelRegistry,
        routerModelId: "router-model",
        memoryStore: store,
      });
      const result = await runner({
        sessionId: "s1",
        userText: "when is the Aurora launch?",
        sink: { publish: () => {} },
      });
      expect(result.status).toBe("completed");
      expect(seenToolContents).toHaveLength(1);
      expect(seenToolContents[0]).toContain('## Memories matching "Aurora launch"');
      expect(seenToolContents[0]).toContain("Aurora launch moved to Friday");
    } finally {
      store.close();
    }
  });

  test("settings and registry reload per run: router model and effort hot-swap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "anon-hot-"));
    try {
      const settingsPath = join(dir, "settings.json");
      const registryPath = join(dir, "models.json");
      await writeFile(
        settingsPath,
        JSON.stringify({ routerModel: "worker-model", defaultEffort: "low" }),
        "utf8",
      );
      await writeFile(
        registryPath,
        JSON.stringify({
          models: [{ id: "worker-model", effort: "medium" }, { id: "cheap-model" }],
        }),
        "utf8",
      );
      const seen: { model: string; effort: string | undefined }[] = [];
      const modelClient = createFakeModelClient((_endpoint, request) => {
        seen.push({ model: request.model, effort: request.effort });
        return [
          { type: "text_delta", text: "ok" },
          { type: "done", finishReason: "stop" },
        ] satisfies ModelEvent[];
      });
      const runner = createComposedSessionRunner({
        modelClient,
        providerConfig,
        settingsPath,
        registryPath,
      });
      const sink = { publish: () => {} };
      const first = await runner({ sessionId: "s1", userText: "hi", sink });
      expect(first.status).toBe("completed");
      // Registry entry effort (medium) beats the settings default (low).
      expect(seen[0]).toEqual({ model: "worker-model", effort: "medium" });

      await writeFile(
        settingsPath,
        JSON.stringify({
          routerModel: "cheap-model",
          defaultEffort: "medium",
          modelEfforts: { "cheap-model": "xhigh" },
        }),
        "utf8",
      );
      const second = await runner({ sessionId: "s1", userText: "again", sink });
      expect(second.status).toBe("completed");
      // Per-model settings override beats the default.
      expect(seen[1]).toEqual({ model: "cheap-model", effort: "xhigh" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("acpRunnerFromConfig maps permission config onto the harness", async () => {
    const fixture = join(import.meta.dir, "fixtures", "fake-acp-agent.ts");
    const previous = process.env["FAKE_ACP_MODE"];
    process.env["FAKE_ACP_MODE"] = "permission";
    try {
      const item: WorkerWorkItem = {
        id: "w1",
        title: "t",
        task: "run echo",
        taskType: "general",
        kind: "acp",
        status: "queued",
      };
      const ctx = { signal: AbortSignal.timeout(30_000), onOutput: () => undefined };

      const denied = acpRunnerFromConfig("fake", {
        command: [process.execPath, fixture],
      });
      expect((await denied.run(item, ctx)).status).toBe("failed");

      const allowed = acpRunnerFromConfig("fake", {
        command: [process.execPath, fixture],
        permission: "allow",
      });
      const outcome = await allowed.run(item, ctx);
      expect(outcome.status).toBe("completed");
      if (outcome.status === "completed") {
        expect(outcome.report.summary).toBe("done");
      }
    } finally {
      if (previous === undefined) {
        delete process.env["FAKE_ACP_MODE"];
      } else {
        process.env["FAKE_ACP_MODE"] = previous;
      }
    }
  });

  test("channels admin: blank secrets keep saved ones; status is redacted; file is 0600", async () => {
    const dir = await mkdtemp(join(tmpdir(), "anon-channels-admin-"));
    try {
      const channelsPath = join(dir, "channels.json");
      const admin = createModelAdmin({
        settingsPath: join(dir, "settings.json"),
        registryPath: join(dir, "models.json"),
        channelsPath,
      });

      expect((await admin.getChannels()).status.telegram.configured).toBe(false);

      const saved = await admin.saveChannels({
        telegram: { botToken: "tok-123", allowChatIds: ["42"] },
      });
      expect(saved.telegram).toEqual({ configured: true, allowChatIds: ["42"] });
      expect(JSON.stringify(saved)).not.toContain("tok-123");
      expect((await stat(channelsPath)).mode & 0o777).toBe(0o600);

      // Blank secret in a present section keeps the stored token.
      await admin.saveChannels({
        telegram: { botToken: "", allowChatIds: ["43"] },
      });
      const onDisk = JSON.parse(await readFile(channelsPath, "utf8")) as {
        telegram: { botToken: string; allowChatIds: string[] };
      };
      expect(onDisk.telegram.botToken).toBe("tok-123");
      expect(onDisk.telegram.allowChatIds).toEqual(["43"]);

      // A section with no stored secret to keep is rejected, file untouched.
      await expect(
        admin.saveChannels({ lark: { appId: "cli_x", appSecret: "" } }),
      ).rejects.toThrow(/lark\.appSecret/);
      expect((await admin.getChannels()).status.telegram.configured).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
