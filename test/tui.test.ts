import { describe, expect, test } from "bun:test";
import type {
  CreateSessionRequest,
  CreateSessionResponse,
  ProtocolEvent,
  SendMessageRequest,
  SendMessageResponse,
  WorkerCompletedEvent,
  WorkerFailedEvent,
  WorkerOutputEvent,
  WorkerQueuedEvent,
  WorkerStartedEvent,
  WorkerTimedOutEvent,
} from "../src/protocol/index.ts";
import {
  TuiApp,
  formatElapsed,
  parseKeyChunk,
  runTerminal,
  runTui,
} from "../src/tui/index.ts";
import type { TuiKey, TuiSessionClient } from "../src/tui/index.ts";
import type { DiscoveredServer } from "../src/client/discovery.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const SESSION_ID = "session-123456789";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

let sequence = 0;
function envelope(timestampMs: number = T0) {
  sequence += 1;
  return {
    eventId: `event-${sequence}`,
    sessionId: SESSION_ID,
    sequence,
    timestamp: iso(timestampMs),
  };
}

function assistantDelta(text: string): ProtocolEvent {
  return { ...envelope(), type: "assistant.delta", text };
}

function assistantCompleted(text: string, finishReason?: string): ProtocolEvent {
  return {
    ...envelope(),
    type: "assistant.completed",
    text,
    ...(finishReason !== undefined ? { finishReason } : {}),
  };
}

function workerQueued(
  workItemId: string,
  timestampMs: number = T0,
  options: { kind?: "native" | "acp"; harness?: string; modelId?: string } = {},
): WorkerQueuedEvent {
  return {
    ...envelope(timestampMs),
    type: "worker.queued",
    workItemId,
    worker: {
      kind: options.kind ?? "native",
      ...(options.harness !== undefined ? { harness: options.harness } : {}),
    },
    ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
  };
}

function workerStarted(
  workItemId: string,
  timestampMs: number = T0,
  options: { kind?: "native" | "acp"; harness?: string; modelId?: string; startedAtMs?: number } = {},
): WorkerStartedEvent {
  return {
    ...envelope(timestampMs),
    type: "worker.started",
    workItemId,
    worker: {
      kind: options.kind ?? "native",
      ...(options.harness !== undefined ? { harness: options.harness } : {}),
    },
    ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
    startedAt: iso(options.startedAtMs ?? timestampMs),
  };
}

function workerOutput(
  workItemId: string,
  text: string,
  timestampMs: number = T0,
): WorkerOutputEvent {
  return { ...envelope(timestampMs), type: "worker.output", workItemId, text };
}

function workerCompleted(workItemId: string, timestampMs: number): WorkerCompletedEvent {
  return {
    ...envelope(timestampMs),
    type: "worker.completed",
    workItemId,
    report: { summary: "done", artifacts: [], errors: [] },
  };
}

function workerFailed(workItemId: string, timestampMs: number): WorkerFailedEvent {
  return {
    ...envelope(timestampMs),
    type: "worker.failed",
    workItemId,
    failure: { kind: "error", message: "boom" },
  };
}

function workerTimedOut(workItemId: string, timestampMs: number): WorkerTimedOutEvent {
  return {
    ...envelope(timestampMs),
    type: "worker.timed_out",
    workItemId,
    failure: { kind: "timeout", message: "too long" },
  };
}

function charKey(text: string): TuiKey {
  return { type: "char", text };
}

class FakeClient implements TuiSessionClient {
  createRequests: (CreateSessionRequest | undefined)[] = [];
  sent: { sessionId: string; content: string }[] = [];
  subscribedSessionId: string | undefined = undefined;
  handler: ((event: ProtocolEvent) => void) | undefined = undefined;
  unsubscribeCount = 0;
  sendImpl:
    | ((sessionId: string, request: SendMessageRequest) => Promise<SendMessageResponse>)
    | undefined = undefined;
  onSubscribe:
    | ((sessionId: string, handler: (event: ProtocolEvent) => void) => void)
    | undefined = undefined;

  async createSession(
    request?: CreateSessionRequest,
  ): Promise<CreateSessionResponse> {
    this.createRequests.push(request);
    return {
      session: {
        id: SESSION_ID,
        ...(request?.title !== undefined ? { title: request.title } : {}),
        status: "active",
        createdAt: iso(T0),
        updatedAt: iso(T0),
      },
    };
  }

  sendMessage(
    sessionId: string,
    request: SendMessageRequest,
  ): Promise<SendMessageResponse> {
    this.sent.push({ sessionId, content: request.content });
    if (this.sendImpl !== undefined) {
      return this.sendImpl(sessionId, request);
    }
    // Pending forever: busy is cleared by assistant.completed events.
    return new Promise<SendMessageResponse>(() => undefined);
  }

  subscribeEvents(
    sessionId: string,
    onEvent: (event: ProtocolEvent) => void,
  ): { unsubscribe(): Promise<void> } {
    this.subscribedSessionId = sessionId;
    this.handler = onEvent;
    this.onSubscribe?.(sessionId, onEvent);
    return {
      unsubscribe: async (): Promise<void> => {
        this.unsubscribeCount += 1;
      },
    };
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function makeApp(nowMs: () => number = () => T0): {
  app: TuiApp;
  client: FakeClient;
  changeCount: () => number;
} {
  const client = new FakeClient();
  let changes = 0;
  const app = new TuiApp({
    client,
    now: () => new Date(nowMs()),
    onChange: () => {
      changes += 1;
    },
  });
  return { app, client, changeCount: () => changes };
}

const encoder = new TextEncoder();

describe("TuiApp", () => {
  test("init creates a TUI session, subscribes, and becomes idle", async () => {
    const { app, client, changeCount } = makeApp();
    expect(app.status).toBe("connecting");
    await app.init();
    expect(client.createRequests).toEqual([{ title: "TUI" }]);
    expect(client.subscribedSessionId).toBe(SESSION_ID);
    expect(app.sessionId).toBe(SESSION_ID);
    expect(app.status).toBe("idle");
    expect(changeCount()).toBeGreaterThan(0);
    expect(app.render().some((line) => line.includes("anon — session-"))).toBe(true);
  });

  test("typing and backspace edit the input line", async () => {
    const { app } = makeApp();
    await app.init();
    app.handleKey(charKey("h"));
    app.handleKey(charKey("i"));
    expect(app.input).toBe("hi");
    app.handleKey({ type: "backspace" });
    expect(app.input).toBe("h");
    app.handleKey({ type: "backspace" });
    app.handleKey({ type: "backspace" });
    expect(app.input).toBe("");
    const lines = app.render(40, 8);
    expect(lines[lines.length - 1]).toBe("> ");
  });

  test("enter submits once, sets busy, and assistant.completed clears busy", async () => {
    const { app, client } = makeApp();
    await app.init();
    for (const ch of "hello") {
      app.handleKey(charKey(ch));
    }
    app.handleKey({ type: "enter" });
    expect(client.sent).toEqual([{ sessionId: SESSION_ID, content: "hello" }]);
    expect(app.input).toBe("");
    expect(app.busy).toBe(true);
    expect(app.transcript).toContainEqual({ kind: "user", text: "hello" });

    app.handleEvent(assistantDelta("Hel"));
    app.handleEvent(assistantDelta("lo"));
    expect(app.busy).toBe(true);
    app.handleEvent(assistantCompleted("Hello"));
    expect(app.busy).toBe(false);
    await flushMicrotasks();
    // Completion was seen, so the pending send must not add an ended line.
    expect(app.transcript.some((line) => line.text.includes("ended without"))).toBe(false);
  });

  test("enter while busy is ignored and keeps the typed input", async () => {
    const { app, client } = makeApp();
    await app.init();
    app.handleKey(charKey("a"));
    app.handleKey({ type: "enter" });
    app.handleKey(charKey("b"));
    app.handleKey({ type: "enter" });
    expect(client.sent).toHaveLength(1);
    expect(app.input).toBe("b");
    expect(app.busy).toBe(true);
  });

  test("enter with blank input or no session does not send", async () => {
    const { app, client } = makeApp();
    app.handleKey(charKey("x"));
    app.handleKey({ type: "enter" });
    expect(client.sent).toHaveLength(0);

    await app.init();
    app.handleKey({ type: "backspace" });
    app.handleKey({ type: "enter" });
    app.handleKey(charKey(" "));
    app.handleKey({ type: "enter" });
    expect(client.sent).toHaveLength(0);
    expect(app.busy).toBe(false);
  });

  test("assistant deltas merge into one transcript line", async () => {
    const { app } = makeApp();
    await app.init();
    app.handleEvent(assistantDelta("Hel"));
    app.handleEvent(assistantDelta("lo"));
    app.handleEvent(assistantDelta(" world"));
    const assistantLines = app.transcript.filter((line) => line.kind === "assistant");
    expect(assistantLines).toEqual([{ kind: "assistant", text: "Hello world" }]);
  });

  test("worker lifecycle populates the panel with elapsed time, frozen on completion", async () => {
    let nowMs = T0;
    const { app } = makeApp(() => nowMs);
    await app.init();

    app.handleEvent(workerQueued("worker-123456", T0, { modelId: "model-1" }));
    app.handleEvent(workerStarted("worker-123456", T0, { modelId: "model-1" }));
    nowMs = T0 + 1500;
    let lines = app.render(80, 24);
    expect(lines.some((line) => line.includes("worker-1"))).toBe(true);
    expect(lines.some((line) => line.includes("native"))).toBe(true);
    expect(lines.some((line) => line.includes("model-1"))).toBe(true);
    expect(lines.some((line) => line.includes("running"))).toBe(true);
    expect(lines.some((line) => line.includes("1.5s"))).toBe(true);

    app.handleEvent(workerOutput("worker-123456", "partial ", T0 + 1000));
    app.handleEvent(workerOutput("worker-123456", "output", T0 + 1500));
    expect(app.workerOutputs.get("worker-123456")).toBe("partial output");
    // Worker output does not pollute the transcript.
    expect(app.transcript.some((line) => line.text.includes("partial"))).toBe(false);

    app.handleEvent(workerCompleted("worker-123456", T0 + 2000));
    nowMs = T0 + 9000;
    lines = app.render(80, 24);
    const workerLine = lines.find((line) => line.includes("worker-1"));
    expect(workerLine).toContain("done");
    expect(workerLine).toContain("2.0s");
    expect(workerLine).not.toContain("9.0s");
    const worker = app.workers.get("worker-123456");
    expect(worker).toBeDefined();
    if (worker !== undefined) {
      expect(app.elapsedOf(worker)).toBe("2.0s");
    }
  });

  test("failed and timed out workers show their terminal states", async () => {
    const { app } = makeApp();
    await app.init();
    app.handleEvent(workerQueued("worker-aaaaaa", T0, { kind: "acp", harness: "codex", modelId: "m" }));
    app.handleEvent(workerStarted("worker-aaaaaa", T0, { kind: "acp", harness: "codex", modelId: "m" }));
    app.handleEvent(workerFailed("worker-aaaaaa", T0 + 500));
    app.handleEvent(workerQueued("worker-bbbbbb", T0, { modelId: "m2" }));
    app.handleEvent(workerTimedOut("worker-bbbbbb", T0 + 500));
    const joined = app.render(120, 24).join("\n");
    expect(joined).toContain("acp/codex");
    expect(joined).toContain("failed");
    expect(joined).toContain("timed_out");
  });

  test("router and model selection events render as system lines", async () => {
    const { app } = makeApp();
    await app.init();
    app.handleEvent({
      ...envelope(),
      type: "router.decision",
      decision: { summary: "split the task", subtasks: [] },
    });
    app.handleEvent({
      ...envelope(),
      type: "model.selection",
      selection: {
        taskType: "coding",
        ranking: [{ modelId: "model-1", rank: 1 }],
        pick: "model-1",
        reasons: ["fast", "cheap"],
      },
    });
    expect(app.transcript).toContainEqual({
      kind: "system",
      text: "[router] split the task",
    });
    expect(app.transcript).toContainEqual({
      kind: "system",
      text: "[model] coding -> model-1 (fast; cheap)",
    });
    const joined = app.render(120, 24).join("\n");
    expect(joined).toContain("# [router] split the task");
    expect(joined).toContain("# [model] coding -> model-1 (fast; cheap)");
  });

  test("assistant.completed with a non-stop finish reason adds a system line", async () => {
    const { app } = makeApp();
    await app.init();
    app.handleEvent(assistantCompleted("partial", "length"));
    expect(app.transcript).toContainEqual({ kind: "system", text: "(length)" });
    app.handleEvent(assistantCompleted("full", "stop"));
    expect(app.transcript.filter((line) => line.text === "(stop)")).toHaveLength(0);
  });

  test("session.created sets the session id only when unset", () => {
    const { app } = makeApp();
    app.handleEvent({ ...envelope(), type: "session.created", title: "TUI" });
    expect(app.sessionId).toBe(SESSION_ID);
    app.handleEvent({
      ...envelope(),
      type: "session.created",
      title: "other",
    });
    expect(app.sessionId).toBe(SESSION_ID);
  });

  test("ctrl-c sets quit; ctrl-l only notifies", async () => {
    const { app, changeCount } = makeApp();
    await app.init();
    const before = changeCount();
    app.handleKey({ type: "ctrl-l" });
    expect(changeCount()).toBe(before + 1);
    expect(app.quit).toBe(false);
    app.handleKey({ type: "ctrl-c" });
    expect(app.quit).toBe(true);
  });

  test("sendMessage rejection clears busy and adds an [error] line", async () => {
    const { app, client } = makeApp();
    client.sendImpl = async () => {
      throw new Error("boom");
    };
    await app.init();
    app.handleKey(charKey("x"));
    app.handleKey({ type: "enter" });
    expect(app.busy).toBe(true);
    await flushMicrotasks();
    expect(app.busy).toBe(false);
    expect(app.transcript).toContainEqual({ kind: "system", text: "[error] boom" });
  });

  test("sendMessage resolving without completion clears busy with an ended line", async () => {
    const { app, client } = makeApp();
    client.sendImpl = async (sessionId) => ({ sessionId });
    await app.init();
    app.handleKey(charKey("x"));
    app.handleKey({ type: "enter" });
    await flushMicrotasks();
    expect(app.busy).toBe(false);
    expect(app.transcript).toContainEqual({
      kind: "system",
      text: "[run ended without completion]",
    });
  });

  test("a completion handled before sendMessage resolves suppresses the ended line", async () => {
    const { app, client } = makeApp();
    client.sendImpl = async (sessionId) => ({ sessionId });
    await app.init();
    app.handleKey(charKey("x"));
    app.handleKey({ type: "enter" });
    app.handleEvent(assistantCompleted("done"));
    await flushMicrotasks();
    expect(app.busy).toBe(false);
    expect(app.transcript.some((line) => line.text.includes("ended without"))).toBe(false);
  });

  test("render truncates lines to width and the frame to height", async () => {
    const { app } = makeApp();
    await app.init();
    app.handleEvent(workerQueued("worker-123456", T0, { modelId: "model-1" }));
    for (let i = 0; i < 20; i += 1) {
      app.handleEvent(assistantDelta(`line-${i} `));
      app.handleEvent(assistantCompleted(`line-${i}`, "stop"));
    }
    const narrow = app.render(10, 24);
    expect(narrow.every((line) => line.length <= 10)).toBe(true);
    const short = app.render(80, 4);
    expect(short.length).toBeLessThanOrEqual(4);
    expect(short[0]).toContain("anon —");
    expect(short[short.length - 1]).toBe("> ");
  });

  test("formatElapsed clamps negative durations", () => {
    expect(formatElapsed(1500)).toBe("1.5s");
    expect(formatElapsed(0)).toBe("0.0s");
    expect(formatElapsed(-250)).toBe("0.0s");
  });
});

describe("parseKeyChunk", () => {
  test("plain text becomes one char key per character", () => {
    expect(parseKeyChunk(encoder.encode("ab"))).toEqual([charKey("a"), charKey("b")]);
  });

  test("CRLF is a single enter; lone CR and LF are enters too", () => {
    expect(parseKeyChunk(encoder.encode("a\r\nb"))).toEqual([
      charKey("a"),
      { type: "enter" },
      charKey("b"),
    ]);
    expect(parseKeyChunk(encoder.encode("\r"))).toEqual([{ type: "enter" }]);
    expect(parseKeyChunk(encoder.encode("\n"))).toEqual([{ type: "enter" }]);
  });

  test("DEL and BS are backspace, 0x03 is ctrl-c, 0x0c is ctrl-l", () => {
    expect(parseKeyChunk(new Uint8Array([0x7f]))).toEqual([{ type: "backspace" }]);
    expect(parseKeyChunk(new Uint8Array([0x08]))).toEqual([{ type: "backspace" }]);
    expect(parseKeyChunk(new Uint8Array([0x03]))).toEqual([{ type: "ctrl-c" }]);
    expect(parseKeyChunk(new Uint8Array([0x0c]))).toEqual([{ type: "ctrl-l" }]);
  });

  test("an escape sequence is a single other key", () => {
    expect(parseKeyChunk(encoder.encode("\x1b[A"))).toEqual([{ type: "other" }]);
    expect(parseKeyChunk(encoder.encode("\x1b[ A"))).toEqual([{ type: "other" }]);
    expect(parseKeyChunk(encoder.encode("a\x1b[Bb"))).toEqual([
      charKey("a"),
      { type: "other" },
      charKey("b"),
    ]);
  });

  test("a truncated escape sequence drops the rest of the chunk", () => {
    expect(parseKeyChunk(encoder.encode("\x1b["))).toEqual([{ type: "other" }]);
  });

  test("multibyte UTF-8 decodes to single char keys per code point", () => {
    expect(parseKeyChunk(encoder.encode("é🙂"))).toEqual([charKey("é"), charKey("🙂")]);
  });
});

async function* stdinOf(...chunks: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

describe("runTerminal", () => {
  test("renders frames, processes input, restores the terminal, and resolves 0", async () => {
    const client = new FakeClient();
    let appRef: TuiApp | undefined = undefined;
    client.sendImpl = (_sessionId, request) => {
      expect(request.content).toBe("hi");
      const app = appRef;
      if (app !== undefined) {
        app.handleEvent(workerQueued("worker-123456", T0, { modelId: "model-1" }));
        app.handleEvent(workerStarted("worker-123456", T0, { modelId: "model-1" }));
      }
      return new Promise<SendMessageResponse>(() => undefined);
    };
    const app = new TuiApp({ client, now: () => new Date(T0) });
    appRef = app;
    await app.init();

    const writes: string[] = [];
    const rawModes: boolean[] = [];
    const exitCode = await runTerminal({
      app,
      stdin: stdinOf(encoder.encode("hi\r"), new Uint8Array([3])),
      write: (text) => {
        writes.push(text);
      },
      setRawMode: (raw) => {
        rawModes.push(raw);
      },
      width: 40,
      height: 8,
    });

    expect(exitCode).toBe(0);
    const joined = writes.join("");
    expect(joined).toContain("\x1b[2J");
    expect(joined).toContain("anon —");
    expect(joined).toContain("model-1");
    expect(joined).toContain("running");
    expect(joined).toContain("\x1b[?25h");
    expect(rawModes).toEqual([true, false]);
    expect(app.quit).toBe(true);
  });

  test("stdin ending immediately restores and resolves 0", async () => {
    const { app } = makeApp();
    await app.init();
    const writes: string[] = [];
    const exitCode = await runTerminal({
      app,
      stdin: stdinOf(),
      write: (text) => {
        writes.push(text);
      },
      setRawMode: () => undefined,
      width: 40,
      height: 8,
    });
    expect(exitCode).toBe(0);
    expect(writes.join("")).toContain("\x1b[?25h");
  });
});

describe("runTui", () => {
  const server: DiscoveredServer = {
    baseUrl: "http://127.0.0.1:1234",
    token: "tok",
    port: 1234,
    pid: 42,
  };

  test("throws a helpful error when no server is discovered", async () => {
    await expect(runTui({ discover: async () => null })).rejects.toThrow(
      /no running anon serve/,
    );
  });

  test("connects to the discovered server and exits 0 on ctrl-c", async () => {
    const client = new FakeClient();
    const seenServers: DiscoveredServer[] = [];
    const writes: string[] = [];
    const exitCode = await runTui({
      discover: async () => server,
      createClient: (discovered) => {
        seenServers.push(discovered);
        return client;
      },
      stdin: stdinOf(new Uint8Array([3])),
      write: (text) => {
        writes.push(text);
      },
      setRawMode: () => undefined,
      width: 40,
      height: 8,
    });
    expect(exitCode).toBe(0);
    expect(seenServers).toEqual([server]);
    expect(client.subscribedSessionId).toBe(SESSION_ID);
    expect(writes.join("")).toContain("anon —");
    expect(writes.join("")).toContain("\x1b[?25h");
    expect(client.unsubscribeCount).toBe(1);
  });
});
