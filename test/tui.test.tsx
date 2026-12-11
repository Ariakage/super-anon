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
  handler: ((event: ProtocolEvent) => void) | undefined = undefined;
  unsubscribed = false;

  async createSession(): Promise<CreateSessionResponse> {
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

describe("runTui", () => {
  test("without a discovered server it fails with guidance", async () => {
    const discover = async (): Promise<DiscoveredServer | null> => null;
    await expect(runTui({ discover })).rejects.toThrow(/no running anon serve/);
  });
});
