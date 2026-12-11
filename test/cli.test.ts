import { describe, expect, test } from "bun:test";
import { USAGE, runCli } from "../src/cli/index.ts";
import type { CliDeps, CliSessionClient } from "../src/cli/index.ts";
import { ensureServer } from "../src/cli/service.ts";
import type { DiscoveredServer } from "../src/client/discovery.ts";
import type {
  GetSessionStateResponse,
  ProtocolEvent,
  Session,
} from "../src/protocol/index.ts";

const SERVER: DiscoveredServer = {
  baseUrl: "http://127.0.0.1:1234",
  token: "test-token",
  port: 1234,
  pid: 999,
};

const SESSION_ID = "session-1";
const T0 = "2026-12-11T00:00:00.000Z";
const T_PLUS_500MS = new Date(Date.parse(T0) + 500).toISOString();
const T_PLUS_1500MS = new Date(Date.parse(T0) + 1500).toISOString();

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: SESSION_ID,
    title: "Test session",
    status: "active",
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function envelope(
  sequence: number,
  timestamp: string,
  sessionId: string = SESSION_ID,
): {
  eventId: string;
  sessionId: string;
  sequence: number;
  timestamp: string;
} {
  return {
    eventId: `event-${sequence}`,
    sessionId,
    sequence,
    timestamp,
  };
}

interface FakeState {
  calls: string[];
  createCount: number;
  handler: ((event: ProtocolEvent) => void) | undefined;
  sent: Array<{ sessionId: string; content: string; hasSignal: boolean }>;
  unsubscribed: number;
}

interface FakeOptions {
  events?: ProtocolEvent[];
  sessions?: Session[];
  createdSession?: Session;
  sessionState?: GetSessionStateResponse;
  cancelled?: boolean;
}

function makeFakeClient(options: FakeOptions = {}): {
  client: CliSessionClient;
  state: FakeState;
} {
  const state: FakeState = {
    calls: [],
    createCount: 0,
    handler: undefined,
    sent: [],
    unsubscribed: 0,
  };

  const client: CliSessionClient = {
    async createSession() {
      state.calls.push("createSession");
      state.createCount += 1;
      return { session: options.createdSession ?? makeSession() };
    },
    async listSessions() {
      state.calls.push("listSessions");
      return { sessions: options.sessions ?? [] };
    },
    async sendMessage(sessionId, request, sendOptions) {
      state.calls.push("sendMessage");
      state.sent.push({
        sessionId,
        content: request.content,
        hasSignal: sendOptions?.signal !== undefined,
      });
      const handler = state.handler;
      if (handler !== undefined) {
        for (const event of options.events ?? []) {
          handler(event);
        }
      }
      return { sessionId };
    },
    async cancelSession(sessionId) {
      state.calls.push("cancelSession");
      return { sessionId, cancelled: options.cancelled ?? true };
    },
    async getSessionState() {
      state.calls.push("getSessionState");
      return (
        options.sessionState ?? {
          session: makeSession(),
          busy: false,
          activeWorkItemIds: [],
        }
      );
    },
    subscribeEvents(_sessionId, onEvent) {
      state.calls.push("subscribeEvents");
      state.handler = onEvent;
      return {
        unsubscribe: async () => {
          state.calls.push("unsubscribe");
          state.unsubscribed += 1;
        },
      };
    },
  };

  return { client, state };
}

function makeDeps(
  client: CliSessionClient,
): { deps: CliDeps; out: string[]; err: string[]; order: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const order: string[] = [];
  const deps: CliDeps = {
    ensureServer: async () => {
      order.push("ensureServer");
      return SERVER;
    },
    createClient: (server) => {
      order.push("createClient");
      expect(server).toBe(SERVER);
      return client;
    },
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      err.push(text);
    },
  };
  return { deps, out, err, order };
}

function successEvents(): ProtocolEvent[] {
  const workItemId = "abcdef1234567890";
  return [
    { ...envelope(0, T0), type: "session.created" },
    {
      ...envelope(1, T0),
      type: "worker.queued",
      workItemId,
      worker: { kind: "native" },
      modelId: "model-x",
    },
    {
      ...envelope(2, T0),
      type: "worker.started",
      workItemId,
      worker: { kind: "native" },
      modelId: "model-x",
      startedAt: T0,
    },
    {
      ...envelope(3, T0),
      type: "model.selection",
      selection: {
        taskType: "coding",
        ranking: [{ modelId: "model-x", rank: 1 }],
        pick: "model-x",
        reasons: ["fast", "cheap"],
      },
    },
    {
      ...envelope(4, T0),
      type: "router.decision",
      decision: { summary: "dispatching the task", subtasks: [] },
    },
    { ...envelope(5, T_PLUS_500MS), type: "worker.output", workItemId, text: "working" },
    { ...envelope(6, T_PLUS_500MS), type: "assistant.delta", text: "Hello " },
    { ...envelope(7, T_PLUS_500MS), type: "assistant.delta", text: "world" },
    {
      ...envelope(8, T_PLUS_1500MS),
      type: "worker.completed",
      workItemId,
      report: { summary: "done", artifacts: [], errors: [] },
    },
    {
      ...envelope(9, T_PLUS_1500MS),
      type: "assistant.completed",
      text: "Hello world",
      finishReason: "stop",
    },
  ];
}

describe("runCli help and argument errors", () => {
  test("no args, --help, -h, and help print USAGE and return 0", async () => {
    for (const args of [[], ["--help"], ["-h"], ["help"]]) {
      const { client } = makeFakeClient();
      const { deps, out, order } = makeDeps(client);
      await expect(runCli(args, deps)).resolves.toBe(0);
      expect(out.join("")).toBe(USAGE);
      expect(order).toEqual([]);
    }
  });

  test("unknown command rejects with usage", async () => {
    const { client } = makeFakeClient();
    const { deps, order } = makeDeps(client);
    await expect(runCli(["frobnicate"], deps)).rejects.toThrow(
      `unknown command "frobnicate"\n${USAGE}`,
    );
    expect(order).toEqual([]);
  });

  test("run without a prompt rejects", async () => {
    const { client } = makeFakeClient();
    const { deps, order } = makeDeps(client);
    await expect(runCli(["run"], deps)).rejects.toThrow(
      "anon run requires a prompt",
    );
    await expect(runCli(["run", "   "], deps)).rejects.toThrow(
      "anon run requires a prompt",
    );
    expect(order).toEqual([]);
  });

  test("status and cancel without a session id reject", async () => {
    const { client } = makeFakeClient();
    const { deps } = makeDeps(client);
    await expect(runCli(["status"], deps)).rejects.toThrow(
      "anon status requires a session id",
    );
    await expect(runCli(["cancel"], deps)).rejects.toThrow(
      "anon cancel requires a session id",
    );
    await expect(runCli(["send"], deps)).rejects.toThrow(
      "anon send requires a session id",
    );
  });

  test("send without a prompt rejects", async () => {
    const { client } = makeFakeClient();
    const { deps } = makeDeps(client);
    await expect(runCli(["send", "session-9"], deps)).rejects.toThrow(
      "anon send requires a prompt",
    );
  });
});

describe("runCli run and send", () => {
  test("run creates a session, subscribes before sending, and streams the answer", async () => {
    const { client, state } = makeFakeClient({ events: successEvents() });
    const { deps, out, err, order } = makeDeps(client);

    await expect(runCli(["run", "Hello", "there"], deps)).resolves.toBe(0);

    expect(out.join("")).toBe("Hello world\n");
    expect(err.join("")).toContain(
      "[worker abcdef12] queued model=model-x elapsed=0.0s\n",
    );
    expect(err.join("")).toContain(
      "[worker abcdef12] running model=model-x elapsed=0.0s\n",
    );
    expect(err.join("")).toContain(
      "[worker abcdef12] running model=model-x elapsed=0.5s\n",
    );
    expect(err.join("")).toContain(
      "[worker abcdef12] done model=model-x elapsed=1.5s\n",
    );
    expect(err.join("")).toContain("[model] coding -> model-x (fast; cheap)\n");
    expect(err.join("")).toContain("[router] dispatching the task\n");

    expect(order).toEqual(["ensureServer", "createClient"]);
    expect(state.createCount).toBe(1);
    expect(state.sent).toEqual([
      { sessionId: SESSION_ID, content: "Hello there", hasSignal: false },
    ]);
    const subscribeIndex = state.calls.indexOf("subscribeEvents");
    const sendIndex = state.calls.indexOf("sendMessage");
    expect(subscribeIndex).toBeGreaterThanOrEqual(0);
    expect(sendIndex).toBeGreaterThan(subscribeIndex);
    expect(state.unsubscribed).toBe(1);
  });

  test("send uses the given session id without creating a session", async () => {
    const events: ProtocolEvent[] = [
      { ...envelope(0, T0, "sess-9"), type: "assistant.delta", text: "Hi\n" },
      {
        ...envelope(1, T0, "sess-9"),
        type: "assistant.completed",
        text: "Hi\n",
      },
    ];
    const { client, state } = makeFakeClient({ events });
    const { deps, out } = makeDeps(client);

    await expect(
      runCli(["send", "sess-9", "Say", "hi"], deps),
    ).resolves.toBe(0);

    expect(state.createCount).toBe(0);
    expect(state.sent).toEqual([
      { sessionId: "sess-9", content: "Say hi", hasSignal: false },
    ]);
    // Streamed text already ends with a newline, so none is added.
    expect(out.join("")).toBe("Hi\n");
    expect(state.unsubscribed).toBe(1);
  });

  test("model selection without a pick or reasons uses fallbacks", async () => {
    const events: ProtocolEvent[] = [
      {
        ...envelope(0, T0),
        type: "model.selection",
        selection: { taskType: "research", ranking: [], reasons: [] },
      },
      { ...envelope(1, T0), type: "assistant.delta", text: "ok" },
      { ...envelope(2, T0), type: "assistant.completed", text: "ok" },
    ];
    const { client } = makeFakeClient({ events });
    const { deps, err } = makeDeps(client);

    await expect(runCli(["run", "hi"], deps)).resolves.toBe(0);
    expect(err.join("")).toContain("[model] research -> - (no reasons)\n");
  });

  test("a run without assistant.completed rejects as incomplete", async () => {
    const events: ProtocolEvent[] = [
      { ...envelope(0, T0), type: "assistant.delta", text: "partial" },
    ];
    const { client, state } = makeFakeClient({ events });
    const { deps, out } = makeDeps(client);

    await expect(runCli(["run", "hi"], deps)).rejects.toThrow(
      `run did not complete (session ${SESSION_ID})`,
    );
    expect(out.join("")).toBe("partial\n");
    expect(state.unsubscribed).toBe(1);
  });

  test("deps.signal is forwarded to sendMessage", async () => {
    const events: ProtocolEvent[] = [
      { ...envelope(0, T0), type: "assistant.delta", text: "ok" },
      { ...envelope(1, T0), type: "assistant.completed", text: "ok" },
    ];
    const { client, state } = makeFakeClient({ events });
    const { deps } = makeDeps(client);
    const controller = new AbortController();
    deps.signal = controller.signal;

    await expect(runCli(["run", "hi"], deps)).resolves.toBe(0);
    expect(state.sent[0]?.hasSignal).toBe(true);
  });
});

describe("runCli sessions, status, and cancel", () => {
  test("sessions lists one line per session", async () => {
    const sessions: Session[] = [
      makeSession({ id: "s1", title: "First", updatedAt: T_PLUS_500MS }),
      {
        id: "s2",
        status: "closed",
        createdAt: T0,
        updatedAt: T_PLUS_1500MS,
      },
    ];
    const { client } = makeFakeClient({ sessions });
    const { deps, out } = makeDeps(client);

    await expect(runCli(["sessions"], deps)).resolves.toBe(0);
    expect(out.join("")).toBe(
      `s1 active First ${T_PLUS_500MS}\ns2 closed - ${T_PLUS_1500MS}\n`,
    );
  });

  test("sessions with none prints a placeholder line", async () => {
    const { client } = makeFakeClient({ sessions: [] });
    const { deps, out } = makeDeps(client);

    await expect(runCli(["sessions"], deps)).resolves.toBe(0);
    expect(out.join("")).toBe("no sessions\n");
  });

  test("status prints session state and active workers", async () => {
    const sessionState: GetSessionStateResponse = {
      session: makeSession({ id: "s1", status: "active" }),
      busy: true,
      activeWorkItemIds: ["w1", "w2"],
    };
    const { client } = makeFakeClient({ sessionState });
    const { deps, out } = makeDeps(client);

    await expect(runCli(["status", "s1"], deps)).resolves.toBe(0);
    expect(out.join("")).toBe(
      "session: s1\nstatus: active\nbusy: true\nactive workers: w1, w2\n",
    );
  });

  test("status with no active workers prints a dash", async () => {
    const sessionState: GetSessionStateResponse = {
      session: makeSession({ id: "s1", status: "closed" }),
      busy: false,
      activeWorkItemIds: [],
    };
    const { client } = makeFakeClient({ sessionState });
    const { deps, out } = makeDeps(client);

    await expect(runCli(["status", "s1"], deps)).resolves.toBe(0);
    expect(out.join("")).toBe(
      "session: s1\nstatus: closed\nbusy: false\nactive workers: -\n",
    );
  });

  test("cancel prints cancelled when a run was cancelled", async () => {
    const { client } = makeFakeClient({ cancelled: true });
    const { deps, out } = makeDeps(client);

    await expect(runCli(["cancel", "s1"], deps)).resolves.toBe(0);
    expect(out.join("")).toBe("cancelled\n");
  });

  test("cancel prints not running when nothing was cancelled", async () => {
    const { client } = makeFakeClient({ cancelled: false });
    const { deps, out } = makeDeps(client);

    await expect(runCli(["cancel", "s1"], deps)).resolves.toBe(0);
    expect(out.join("")).toBe("not running\n");
  });

  test("CliDeps.discover is forwarded to the default ensure path", async () => {
    const { client } = makeFakeClient({ sessions: [] });
    const out: string[] = [];
    let seenServer: DiscoveredServer | undefined;
    const deps: CliDeps = {
      discover: async () => SERVER,
      createClient: (server) => {
        seenServer = server;
        return client;
      },
      stdout: (text) => {
        out.push(text);
      },
      stderr: () => {},
    };

    await expect(runCli(["sessions"], deps)).resolves.toBe(0);
    expect(seenServer).toBe(SERVER);
    expect(out.join("")).toBe("no sessions\n");
  });
});

describe("ensureServer", () => {
  test("returns a discovered server without spawning", async () => {
    let spawns = 0;
    const server = await ensureServer({
      discover: async () => SERVER,
      spawnServer: () => {
        spawns += 1;
      },
      sleep: async () => {},
    });
    expect(server).toBe(SERVER);
    expect(spawns).toBe(0);
  });

  test("spawns once and polls until discovery finds the server", async () => {
    let discoverCalls = 0;
    let spawns = 0;
    let sleeps = 0;
    const server = await ensureServer({
      discover: async () => {
        discoverCalls += 1;
        // Initial check plus the third poll.
        return discoverCalls >= 4 ? SERVER : null;
      },
      spawnServer: () => {
        spawns += 1;
      },
      timeoutMs: 5000,
      pollMs: 50,
      sleep: async () => {
        sleeps += 1;
      },
    });
    expect(server).toBe(SERVER);
    expect(spawns).toBe(1);
    expect(sleeps).toBe(3);
    expect(discoverCalls).toBe(4);
  });

  test("times out when the server never appears", async () => {
    let spawns = 0;
    await expect(
      ensureServer({
        discover: async () => null,
        spawnServer: () => {
          spawns += 1;
        },
        timeoutMs: 100,
        pollMs: 50,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/timed out waiting for anon serve/);
    expect(spawns).toBe(1);
  });
});
