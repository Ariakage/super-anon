import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import type {
  CreateSessionResponse,
  ProtocolEvent,
  SendMessageResponse,
} from "../src/protocol/index.ts";
import { AnonTuiApp, TuiApp, formatElapsed, runTui } from "../src/tui/index.tsx";
import type { TuiSessionClient } from "../src/tui/index.tsx";
import type { DiscoveredServer } from "../src/client/discovery.ts";
import type { MemoryRecordWire } from "../src/client/index.ts";

const SESSION_ID = "session-123456789";
let sequence = 0;

function envelope(timestampMs: number = Date.parse("2026-01-01T00:00:00.000Z")) {
  sequence += 1;
  return {
    eventId: `event-${sequence}`,
    sessionId: SESSION_ID,
    sequence,
    timestamp: new Date(timestampMs).toISOString(),
  };
}

class FakeClient implements TuiSessionClient {
  sent: { sessionId: string; content: string }[] = [];
  cancelCalls: string[] = [];
  createCount = 0;
  settings: Record<string, unknown> = {
    routerModel: "m1",
    defaultEffort: "medium",
    acpHarnesses: { codex: { command: ["codex-acp"], permission: "allow" } },
  };
  models: { id: string; tags?: string[]; effort?: string; benchmarks?: Record<string, number> }[] = [
    { id: "m1", tags: ["fast"], benchmarks: { coding: 80 } },
    { id: "m2" },
  ];
  savedSettings: Record<string, unknown>[] = [];
  upserted: { id: string; tags?: string[]; effort?: string; benchmarks?: Record<string, number> }[] = [];
  memories: MemoryRecordWire[] = [
    {
      id: "abcdef1234567890",
      scopeKind: "local",
      scopeId: "local",
      sessionId: SESSION_ID,
      role: "user",
      content: "prefers jasmine tea",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      accessCount: 0,
    },
  ];

  async listMemory() {
    return { memories: this.memories };
  }

  async getSettings() {
    return { settings: this.settings as never, path: "/fake/settings.json" };
  }

  async saveSettings(next: never) {
    this.savedSettings.push(next as Record<string, unknown>);
    this.settings = next as Record<string, unknown>;
    return { settings: next };
  }

  async listModels() {
    return {
      models: this.models as never,
      reachableModelIds: ["m1", "m2"],
      path: "/fake/models.json",
    };
  }

  async upsertModel(entry: never) {
    const model = entry as (typeof this.models)[number];
    this.upserted.push(model);
    this.models = [...this.models.filter((m) => m.id !== model.id), model];
    return model as never;
  }

  async deleteModel(id: string) {
    const before = this.models.length;
    this.models = this.models.filter((m) => m.id !== id);
    return { deleted: this.models.length < before };
  }
  handler: ((event: ProtocolEvent) => void) | undefined = undefined;
  unsubscribed = false;

  async listSessions() {
    return {
      sessions: [
        {
          id: SESSION_ID,
          title: "TUI",
          status: "active" as const,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "other-session-9",
          title: "Earlier work",
          status: "closed" as const,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
  }

  async cancelSession(sessionId: string) {
    this.cancelCalls.push(sessionId);
    return { sessionId, cancelled: true };
  }

  async createSession(): Promise<CreateSessionResponse> {
    this.createCount += 1;
    return {
      session: {
        id: SESSION_ID,
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    };
  }

  async sendMessage(
    sessionId: string,
    request: { content: string },
  ): Promise<SendMessageResponse> {
    this.sent.push({ sessionId, content: request.content });
    return { sessionId };
  }

  subscribeEvents(
    _sessionId: string,
    onEvent: (event: ProtocolEvent) => void,
  ): { unsubscribe(): Promise<void> } {
    this.handler = onEvent;
    return {
      unsubscribe: async () => {
        this.unsubscribed = true;
      },
    };
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("TuiApp state", () => {
  test("init creates a session and subscribes; deltas merge and completion clears busy", async () => {
    const client = new FakeClient();
    const app = new TuiApp({ client });
    await app.init();
    expect(app.sessionId).toBe(SESSION_ID);
    expect(app.status).toBe("idle");

    expect(app.submitText("hello there")).toBe(true);
    expect(app.busy).toBe(true);
    client.handler?.({ ...envelope(), type: "assistant.delta", text: "he" });
    client.handler?.({ ...envelope(), type: "assistant.delta", text: "llo" });
    expect(app.transcript).toEqual([
      { kind: "user", text: "hello there" },
      { kind: "assistant", text: "hello" },
    ]);
    client.handler?.({
      ...envelope(),
      type: "assistant.completed",
      text: "hello",
      finishReason: "stop",
    });
    expect(app.busy).toBe(false);
    await flushMicrotasks();
    expect(client.sent).toEqual([{ sessionId: SESSION_ID, content: "hello there" }]);
  });

  test("submitText rejects blank and busy submissions; send failure surfaces as a system line", async () => {
    const client = new FakeClient();
    const app = new TuiApp({ client });
    await app.init();
    expect(app.submitText("   ")).toBe(false);
    expect(app.submitText("first")).toBe(true);
    expect(app.submitText("second while busy")).toBe(false);
    expect(client.sent).toHaveLength(1);
    await flushMicrotasks();
    // No completion arrived: busy clears with an ended-without-completion line.
    expect(app.busy).toBe(false);
    expect(app.transcript.at(-1)).toEqual({
      kind: "system",
      text: "[run ended without completion]",
    });
  });

  test("worker lifecycle populates the panel and freezes elapsed at completion", async () => {
    const startMs = Date.parse("2026-01-01T00:00:01.000Z");
    const app = new TuiApp({
      client: new FakeClient(),
      now: () => new Date(startMs + 2500),
    });
    await app.init();
    const handler = (event: ProtocolEvent) => app.handleEvent(event);
    handler({
      ...envelope(startMs),
      type: "worker.queued",
      workItemId: "w-1",
      worker: { kind: "native" },
      modelId: "model-a",
    });
    handler({
      ...envelope(startMs),
      type: "worker.started",
      workItemId: "w-1",
      worker: { kind: "native" },
      modelId: "model-a",
      startedAt: new Date(startMs).toISOString(),
    });
    const worker = app.workers.get("w-1");
    expect(worker?.state).toBe("running");
    expect(worker !== undefined && app.elapsedOf(worker)).toBe("2.5s");
    handler({
      ...envelope(startMs + 2000),
      type: "worker.completed",
      workItemId: "w-1",
      report: { summary: "done", artifacts: [], errors: [] },
    });
    expect(worker !== undefined && app.elapsedOf(worker)).toBe("2.0s");
    expect(formatElapsed(-1)).toBe("0.0s");
  });

  test("toggleExpanded flips the fold state", async () => {
    const app = new TuiApp({ client: new FakeClient() });
    expect(app.expanded).toBe(false);
    app.toggleExpanded();
    expect(app.expanded).toBe(true);
  });
});

describe("TuiApp commands", () => {
  test("help, sessions, status, cancel, clear, expand, unknown, quit", async () => {
    const client = new FakeClient();
    const app = new TuiApp({ client });
    await app.init();

    expect(await app.executeCommand("help", "")).toBe("handled");
    expect(app.transcript.at(-1)?.text).toContain("/help —");

    expect(await app.executeCommand("sessions", "")).toBe("handled");
    expect(app.transcript.at(-1)?.text).toContain("(current)");
    expect(app.transcript.at(-1)?.text).toContain("Earlier work");

    expect(await app.executeCommand("status", "")).toBe("handled");
    expect(app.transcript.at(-1)?.text).toContain("active workers: 0");

    expect(await app.executeCommand("cancel", "")).toBe("handled");
    expect(client.cancelCalls).toEqual([SESSION_ID]);
    expect(app.transcript.at(-1)?.text).toBe("cancelled");

    expect(await app.executeCommand("expand", "")).toBe("handled");
    expect(app.expanded).toBe(true);

    expect(await app.executeCommand("bogus", "")).toBe("handled");
    expect(app.transcript.at(-1)?.text).toContain("unknown command: /bogus");

    expect(await app.executeCommand("clear", "")).toBe("handled");
    expect(app.transcript).toEqual([]);

    expect(await app.executeCommand("quit", "")).toBe("quit");
  });

  test("/memory lists memories as system lines and handles the empty case", async () => {
    const client = new FakeClient();
    const app = new TuiApp({ client });
    await app.init();

    expect(await app.executeCommand("memory", "")).toBe("handled");
    expect(app.transcript.at(-1)).toEqual({
      kind: "system",
      text: "- abcdef12 [local:local] prefers jasmine tea",
    });

    client.memories = [];
    expect(await app.executeCommand("memory", "")).toBe("handled");
    expect(app.transcript.at(-1)).toEqual({
      kind: "system",
      text: "(no memories)",
    });
  });

  test("/new rotates the session and resets the transcript", async () => {
    const client = new FakeClient();
    const app = new TuiApp({ client });
    await app.init();
    app.handleEvent({ ...envelope(), type: "assistant.delta", text: "old" });
    expect(app.transcript).toHaveLength(1);
    expect(await app.executeCommand("new", "")).toBe("handled");
    expect(client.createCount).toBe(2);
    expect(app.transcript).toEqual([{ kind: "system", text: "New session started." }]);
    expect(app.busy).toBe(false);
  });
});

describe("AnonTuiApp rendering (OpenTUI test renderer)", () => {
  test("renders transcript, folded system line, worker sidebar, and submits via textarea", async () => {
    const client = new FakeClient();
    const t0 = Date.parse("2026-01-01T00:00:00.000Z");
    const state = new TuiApp({ client, now: () => new Date(t0 + 1500) });
    await state.init();
    state.handleEvent({ ...envelope(), type: "assistant.delta", text: "streamed answer" });
    state.handleEvent({
      ...envelope(),
      type: "router.decision",
      decision: { summary: "Calling tools: dispatch_workers", subtasks: [] },
    });
    state.handleEvent({
      ...envelope(t0),
      type: "worker.started",
      workItemId: "w-1",
      worker: { kind: "acp", harness: "codex-acp" },
      modelId: "gpt-x",
      startedAt: new Date(t0).toISOString(),
    });

    const setup = await testRender(<AnonTuiApp state={state} onQuit={() => {}} />, {
      width: 100,
      height: 30,
    });
    try {
      await setup.flush();
      let frame = setup.captureCharFrame();
      expect(frame).toContain("streamed answer");
      expect(frame).toContain("acp/codex-acp");
      expect(frame).toContain("1.5s");
      expect(frame).toContain("gpt-x");
      expect(frame).toContain("Workers");
      expect(frame).toContain("Context");
      // Folded by default: the long router line is collapsed to one line.
      expect(frame).toContain("▸ [router] Calling tools: dispatch_workers");

      // Type into the textarea and submit with enter.
      await setup.mockInput.typeText("hello tui");
      setup.mockInput.pressEnter();
      await setup.waitFor(() => client.sent.length === 1);
      await setup.flush();
      frame = setup.captureCharFrame();
      expect(frame).toContain("hello tui");
      expect(client.sent).toEqual([{ sessionId: SESSION_ID, content: "hello tui" }]);
    } finally {
      await setup.dispose();
    }
  });
});

describe("command palette (slash typing and ctrl+p)", () => {
  test("typing /he filters, Tab completes into the input, Enter executes without sending", async () => {
    const client = new FakeClient();
    const state = new TuiApp({ client });
    await state.init();
    const setup = await testRender(<AnonTuiApp state={state} onQuit={() => {}} />, {
      width: 100,
      height: 30,
    });
    try {
      await setup.mockInput.typeText("/he");
      await setup.flush();
      let frame = setup.captureCharFrame();
      expect(frame).toContain("/help");

      await setup.mockInput.pressTab();
      await setup.flush();
      frame = setup.captureCharFrame();
      expect(frame).toContain("/help");
      expect(client.sent).toEqual([]);

      setup.mockInput.pressEnter();
      await setup.waitFor(() =>
        state.transcript.some((line) => line.text.startsWith("Commands:")),
      );
      await setup.flush();
      expect(client.sent).toEqual([]);
      frame = setup.captureCharFrame();
      expect(frame).toContain("Commands:");
    } finally {
      await setup.dispose();
    }
  });

  test("ctrl+p opens the menu, typing filters, Enter runs the selected command", async () => {
    const client = new FakeClient();
    const state = new TuiApp({ client });
    await state.init();
    const setup = await testRender(<AnonTuiApp state={state} onQuit={() => {}} />, {
      width: 100,
      height: 30,
    });
    try {
      setup.mockInput.pressKey("p", { ctrl: true });
      await setup.flush();
      let frame = setup.captureCharFrame();
      expect(frame).toContain("Commands — type to filter");
      expect(frame).toContain("/new");

      await setup.mockInput.typeText("can");
      await setup.flush();
      frame = setup.captureCharFrame();
      expect(frame).toContain("/cancel");

      setup.mockInput.pressEnter();
      await setup.waitFor(() => client.cancelCalls.length === 1);
      expect(client.cancelCalls).toEqual([SESSION_ID]);
      expect(client.sent).toEqual([]);
    } finally {
      await setup.dispose();
    }
  });
});

describe("model settings commands", () => {
  test("/effort sets default and per-model; /tag and /score upsert entries; /model sets router", async () => {
    const client = new FakeClient();
    const app = new TuiApp({ client });
    await app.init();
    expect(app.settings?.routerModel).toBe("m1");

    expect(await app.executeCommand("effort", "high")).toBe("handled");
    expect(client.savedSettings.at(-1)).toMatchObject({ defaultEffort: "high" });

    expect(await app.executeCommand("effort", "m2 low")).toBe("handled");
    expect(client.savedSettings.at(-1)).toMatchObject({
      modelEfforts: { m2: "low" },
    });

    expect(await app.executeCommand("effort", "bogus")).toBe("handled");
    expect(app.transcript.at(-1)?.text).toContain("usage: /effort");

    expect(await app.executeCommand("tag", "m2 cheap")).toBe("handled");
    expect(client.upserted.at(-1)).toMatchObject({ id: "m2", tags: ["cheap"] });

    expect(await app.executeCommand("score", "m1 coding 95")).toBe("handled");
    expect(client.upserted.at(-1)?.benchmarks).toMatchObject({ coding: 95 });

    expect(await app.executeCommand("score", "m1 coding nope")).toBe("handled");
    expect(app.transcript.at(-1)?.text).toContain("usage: /score");

    expect(await app.executeCommand("model", "m2")).toBe("handled");
    expect(client.savedSettings.at(-1)).toMatchObject({ routerModel: "m2" });
    expect(app.settings?.routerModel).toBe("m2");

    expect(await app.executeCommand("harness", "")).toBe("handled");
    expect(app.transcript.at(-1)?.text).toContain("codex: codex-acp (permission=allow)");
  });
});

describe("model settings modals", () => {
  test("/models opens the editor; typing tags and ctrl+s saves via upsert", async () => {
    const client = new FakeClient();
    const state = new TuiApp({ client });
    await state.init();
    const setup = await testRender(<AnonTuiApp state={state} onQuit={() => {}} />, {
      width: 100,
      height: 30,
    });
    try {
      await setup.mockInput.typeText("/models");
      await setup.flush();
      setup.mockInput.pressEnter();
      await setup.flush();
      let frame = setup.captureCharFrame();
      expect(frame).toContain("Models");
      expect(frame).toContain("m1");

      setup.mockInput.pressEnter();
      await setup.flush();
      frame = setup.captureCharFrame();
      expect(frame).toContain("Edit model — m1");
      expect(frame).toContain("Tags (comma separated)");
      expect(frame).toContain("coding");

      await setup.mockInput.typeText(", cheap");
      await setup.waitFor(() => setup.captureCharFrame().includes("cheap"));
      setup.mockInput.pressKey("s", { ctrl: true });
      await setup.waitFor(() => client.upserted.length === 1);
      expect(client.upserted[0]).toMatchObject({ id: "m1", tags: ["fast", "cheap"] });
      expect(client.upserted[0]?.benchmarks).toMatchObject({ coding: 80 });
    } finally {
      await setup.dispose();
    }
  });

  test("/settings modal saves router model and default effort", async () => {
    const client = new FakeClient();
    const state = new TuiApp({ client });
    await state.init();
    const setup = await testRender(<AnonTuiApp state={state} onQuit={() => {}} />, {
      width: 100,
      height: 30,
    });
    try {
      setup.mockInput.pressKey("p", { ctrl: true });
      await setup.mockInput.typeText("settings");
      await setup.flush();
      setup.mockInput.pressEnter();
      await setup.flush();
      let frame = setup.captureCharFrame();
      expect(frame).toContain("Model settings");
      expect(frame).toContain("Router model");
      expect(frame).toContain("m2");

      // down: move selection to m2; tab: effort; right: cycle effort; tab tab: save; enter.
      setup.mockInput.pressKey("ARROW_DOWN");
      await setup.flush();
      setup.mockInput.pressTab();
      await setup.flush();
      setup.mockInput.pressKey("ARROW_RIGHT");
      await setup.flush();
      setup.mockInput.pressTab();
      await setup.flush();
      frame = setup.captureCharFrame();
      expect(frame).toContain("Save");
      setup.mockInput.pressTab();
      // focus is now on Save? settings fields: model -> effort -> save -> cancel;
      // two tabs from effort land on cancel, so tab back once via shift+tab path:
      // simpler: ctrl+s saves from anywhere in the modal.
      setup.mockInput.pressKey("s", { ctrl: true });
      await setup.waitFor(() => client.savedSettings.length === 1);
      const saved = client.savedSettings[0] as { routerModel?: string; defaultEffort?: string };
      expect(saved.routerModel).toBe("m2");
      expect(saved.defaultEffort).toBe("high");
    } finally {
      await setup.dispose();
    }
  });
});

describe("runTui", () => {
  test("without a discovered server it fails with guidance", async () => {
    const discover = async (): Promise<DiscoveredServer | null> => null;
    await expect(runTui({ discover })).rejects.toThrow(/no running anon serve/);
  });
});
