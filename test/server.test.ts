import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelsConfigError, isProtocolEvent } from "../src/protocol/index.ts";
import type { ProtocolEvent } from "../src/protocol/index.ts";
import {
  SessionService,
} from "../src/runtime/router/session-service.ts";
import type { SessionRunner } from "../src/runtime/router/types.ts";
import {
  ServerAlreadyRunningError,
  createSessionApp,
  parseServeArgs,
  redactRequestPath,
  runServe,
  startSessionServer,
  tokenMatches,
} from "../src/server/index.ts";
import type {
  ModelAdminApi,
  RunningServer,
} from "../src/server/index.ts";
import { AnonSettingsError } from "../src/runtime/settings/index.ts";

const TOKEN = "test-token-SECRETVALUE";
const BASE = "http://127.0.0.1:12345";

const stubRunner: SessionRunner = async (input) => {
  const text = `echo: ${input.userText}`;
  input.sink.publish({ type: "assistant.delta", text });
  input.sink.publish({ type: "assistant.completed", text, finishReason: "stop" });
  return { status: "completed", text, turns: 1, toolCalls: 0 };
};

function makeHandler(
  runner: SessionRunner = stubRunner,
): {
  service: SessionService;
  handler: (request: Request) => Promise<Response>;
  logs: string[];
} {
  const service = new SessionService({ runner });
  const logs: string[] = [];
  const app = createSessionApp({
    service,
    token: TOKEN,
    logger: (line) => {
      logs.push(line);
    },
  });
  const handler = (request: Request): Promise<Response> => app.handle(request);
  return { service, handler, logs };
}

function authedRequest(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${TOKEN}`);
  return new Request(`${BASE}${path}`, { ...init, headers });
}

async function expectProtocolError(
  response: Response | undefined,
  status: number,
  code: string,
): Promise<void> {
  if (response === undefined) {
    throw new Error(`expected a ${status} response, handler returned undefined`);
  }
  expect(response.status).toBe(status);
  const body: unknown = await response.json();
  expect(body).toEqual({
    error: { code, message: expect.any(String) as string },
  });
}

function makeTempState(): { dir: string; stateFilePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "anon-server-test-"));
  mkdirSync(dir, { recursive: true });
  return { dir, stateFilePath: join(dir, "server.json") };
}

function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  if (!condition()) {
    throw new Error(`timed out waiting for ${description}`);
  }
}

async function startTestServer(
  stateFilePath: string,
  runner: SessionRunner = stubRunner,
): Promise<{ server: RunningServer; logs: string[] }> {
  const logs: string[] = [];
  const server = await startSessionServer({
    port: 0,
    token: TOKEN,
    runner,
    stateFilePath,
    logger: (line) => {
      logs.push(line);
    },
  });
  return { server, logs };
}

describe("redactRequestPath", () => {
  test("returns only the pathname for absolute URLs", () => {
    expect(
      redactRequestPath(`http://127.0.0.1:9/sessions/abc/events?token=${TOKEN}`),
    ).toBe("/sessions/abc/events");
    expect(redactRequestPath("http://127.0.0.1:9/sessions#frag")).toBe("/sessions");
  });

  test("strips from the first ? for relative or unparseable input", () => {
    expect(redactRequestPath(`/sessions?token=${TOKEN}`)).toBe("/sessions");
    expect(redactRequestPath(`not a url?token=${TOKEN}`)).toBe("not a url");
    expect(redactRequestPath("/sessions")).toBe("/sessions");
  });
});

describe("tokenMatches", () => {
  test("matches only the exact token", () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches("wrong", TOKEN)).toBe(false);
    expect(tokenMatches(`${TOKEN}x`, TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN.slice(0, -1), TOKEN)).toBe(false);
    expect(tokenMatches(null, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
    expect(tokenMatches("", TOKEN)).toBe(false);
  });
});

describe("createSessionApp security checks", () => {
  test("missing bearer token is 401 unauthorized", async () => {
    const { handler } = makeHandler();
    const response = await handler(new Request(`${BASE}/sessions`));
    await expectProtocolError(response, 401, "unauthorized");
  });

  test("wrong bearer token is 401 unauthorized", async () => {
    const { handler } = makeHandler();
    const response = await handler(
      new Request(`${BASE}/sessions`, {
        headers: { Authorization: "Bearer wrong-token" },
      }),
    );
    await expectProtocolError(response, 401, "unauthorized");
  });

  test("wrong token on the events route is 401", async () => {
    const { handler, service } = makeHandler();
    const { session } = await service.createSession();
    const response = await handler(
      new Request(`${BASE}/sessions/${session.id}/events?token=wrong`),
    );
    await expectProtocolError(response, 401, "unauthorized");
  });

  test("non-loopback Host header is 403 forbidden", async () => {
    const { handler } = makeHandler();
    const response = await handler(
      new Request(`${BASE}/sessions`, {
        headers: { Authorization: `Bearer ${TOKEN}`, Host: "evil.example.com" },
      }),
    );
    await expectProtocolError(response, 403, "forbidden");
  });

  test("localhost and bracketed IPv6 loopback Host headers are allowed", async () => {
    const { handler } = makeHandler();
    for (const host of ["localhost:12345", "[::1]:12345", "127.0.0.1:12345"]) {
      const response = await handler(
        new Request(`${BASE}/sessions`, {
          headers: { Authorization: `Bearer ${TOKEN}`, Host: host },
        }),
      );
      expect(response?.status).toBe(200);
    }
  });

  test("cross-site Origin is 403 forbidden", async () => {
    const { handler } = makeHandler();
    const response = await handler(
      new Request(`${BASE}/sessions`, {
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Origin: "https://evil.example",
        },
      }),
    );
    await expectProtocolError(response, 403, "forbidden");
  });

  test("loopback Origin is allowed and missing Origin is allowed", async () => {
    const { handler } = makeHandler();
    const withOrigin = await handler(
      new Request(`${BASE}/sessions`, {
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Origin: "http://localhost:3000",
        },
      }),
    );
    expect(withOrigin?.status).toBe(200);
    const withoutOrigin = await handler(authedRequest("/sessions"));
    expect(withoutOrigin?.status).toBe(200);
  });
});

describe("createSessionApp routing", () => {
  test("unknown route is 404 not_found", async () => {
    const { handler } = makeHandler();
    const response = await handler(authedRequest("/no-such-route"));
    await expectProtocolError(response, 404, "not_found");
  });

  test("known path with wrong method is 405 method_not_allowed", async () => {
    const { handler } = makeHandler();
    await expectProtocolError(
      await handler(authedRequest("/sessions", { method: "DELETE" })),
      405,
      "method_not_allowed",
    );
    await expectProtocolError(
      await handler(authedRequest("/sessions/some-id/messages", { method: "GET" })),
      405,
      "method_not_allowed",
    );
    await expectProtocolError(
      await handler(authedRequest("/sessions/some-id", { method: "PUT" })),
      405,
      "method_not_allowed",
    );
  });

  test("malformed JSON body is 400 invalid_request", async () => {
    const { handler } = makeHandler();
    const response = await handler(
      authedRequest("/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      }),
    );
    await expectProtocolError(response, 400, "invalid_request");
  });

  test("non-string title is 400 invalid_request", async () => {
    const { handler } = makeHandler();
    const response = await handler(
      authedRequest("/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: 123 }),
      }),
    );
    await expectProtocolError(response, 400, "invalid_request");
  });

  test("send without a string content is 400 invalid_request", async () => {
    const { handler } = makeHandler();
    const created = await handler(
      authedRequest("/sessions", { method: "POST", body: "{}" }),
    );
    if (created === undefined) {
      throw new Error("expected create response");
    }
    const createdBody: unknown = await created.json();
    if (
      typeof createdBody !== "object" ||
      createdBody === null ||
      !("session" in createdBody)
    ) {
      throw new Error("expected a session in create response");
    }
    const sessionId = (createdBody as { session: { id: string } }).session.id;

    for (const body of ["{}", JSON.stringify({ content: 42 })]) {
      await expectProtocolError(
        await handler(
          authedRequest(`/sessions/${sessionId}/messages`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          }),
        ),
        400,
        "invalid_request",
      );
    }
  });

  test("send to an unknown session is 404 session_not_found", async () => {
    const { handler } = makeHandler();
    const response = await handler(
      authedRequest("/sessions/missing/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "hi" }),
      }),
    );
    await expectProtocolError(response, 404, "session_not_found");
  });

  test("create/list/get/send/cancel round-trip against a stub runner", async () => {
    const { handler, service } = makeHandler();

    const created = await handler(
      authedRequest("/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Round trip" }),
      }),
    );
    expect(created?.status).toBe(200);
    const createdBody: unknown = await created?.json();
    if (
      typeof createdBody !== "object" ||
      createdBody === null ||
      !("session" in createdBody)
    ) {
      throw new Error("expected a session in create response");
    }
    const session = (createdBody as { session: { id: string; title?: string } })
      .session;
    expect(session.title).toBe("Round trip");

    const events: ProtocolEvent[] = [];
    service.subscribe(session.id, (event) => {
      events.push(event);
    });

    const listed = await handler(authedRequest("/sessions"));
    expect(listed?.status).toBe(200);
    const listedBody: unknown = await listed?.json();
    expect(listedBody).toMatchObject({
      sessions: [{ id: session.id, title: "Round trip" }],
    });

    const state = await handler(authedRequest(`/sessions/${session.id}`));
    expect(state?.status).toBe(200);
    const stateBody: unknown = await state?.json();
    expect(stateBody).toMatchObject({
      session: { id: session.id },
      busy: false,
    });

    const sent = await handler(
      authedRequest(`/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "hello" }),
      }),
    );
    expect(sent?.status).toBe(200);
    const sentBody: unknown = await sent?.json();
    expect(sentBody).toEqual({ sessionId: session.id });

    expect(events.map((event) => event.type)).toEqual([
      "assistant.delta",
      "assistant.completed",
    ]);
    const delta = events[0];
    if (delta?.type === "assistant.delta") {
      expect(delta.text).toBe("echo: hello");
    } else {
      throw new Error("expected assistant.delta as first event");
    }

    const cancelled = await handler(
      authedRequest(`/sessions/${session.id}/cancel`, { method: "POST" }),
    );
    expect(cancelled?.status).toBe(200);
    const cancelBody: unknown = await cancelled?.json();
    expect(cancelBody).toEqual({ sessionId: session.id, cancelled: false });
  });

  test("create with an empty body succeeds", async () => {
    const { handler } = makeHandler();
    const response = await handler(
      authedRequest("/sessions", { method: "POST" }),
    );
    expect(response?.status).toBe(200);
  });

  test("memoryScope in the send body is validated and forwarded to the runner", async () => {
    const seenScopes: unknown[] = [];
    const capturingRunner: SessionRunner = async (input) => {
      seenScopes.push(input.memoryScope);
      input.sink.publish({ type: "assistant.delta", text: "ok" });
      input.sink.publish({
        type: "assistant.completed",
        text: "ok",
        finishReason: "stop",
      });
      return { status: "completed", text: "ok", turns: 1, toolCalls: 0 };
    };
    const { handler, service } = makeHandler(capturingRunner);
    const { session } = await service.createSession();

    const ok = await handler(
      authedRequest(`/sessions/${session.id}/messages`, {
        method: "POST",
        body: JSON.stringify({
          content: "hi",
          memoryScope: { kind: "chat", id: "telegram:1" },
        }),
      }),
    );
    expect(ok?.status).toBe(200);
    expect(seenScopes).toEqual([{ kind: "chat", id: "telegram:1" }]);

    const bad = await handler(
      authedRequest(`/sessions/${session.id}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: "hi", memoryScope: { kind: "bogus", id: "x" } }),
      }),
    );
    expect(bad?.status).toBe(400);
    expect(seenScopes).toHaveLength(1);
  });

  test("second send while busy is 409 session_busy, cancel settles the run", async () => {
    const hangingRunner: SessionRunner = (input) =>
      new Promise((resolve) => {
        input.signal?.addEventListener(
          "abort",
          () => {
            resolve({ status: "cancelled", text: "", turns: 1, toolCalls: 0 });
          },
          { once: true },
        );
      });
    const { handler, service } = makeHandler(hangingRunner);
    const created = await handler(
      authedRequest("/sessions", { method: "POST", body: "{}" }),
    );
    const createdBody: unknown = await created?.json();
    if (
      typeof createdBody !== "object" ||
      createdBody === null ||
      !("session" in createdBody)
    ) {
      throw new Error("expected a session in create response");
    }
    const sessionId = (createdBody as { session: { id: string } }).session.id;

    const firstSend = handler(
      authedRequest(`/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "one" }),
      }),
    );
    try {
      const deadline = Date.now() + 3000;
      let becameBusy = false;
      while (Date.now() < deadline) {
        const state = await service.getSessionState(sessionId);
        if (state.busy) {
          becameBusy = true;
          break;
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
      }
      if (!becameBusy) {
        throw new Error("session never became busy");
      }

      const second = await handler(
        authedRequest(`/sessions/${sessionId}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "two" }),
        }),
      );
      await expectProtocolError(second, 409, "session_busy");

      const cancelled = await handler(
        authedRequest(`/sessions/${sessionId}/cancel`, { method: "POST" }),
      );
      expect(cancelled?.status).toBe(200);
      const cancelBody: unknown = await cancelled?.json();
      expect(cancelBody).toEqual({ sessionId, cancelled: true });
    } finally {
      // Ensure the hanging run settles even if an assertion above failed.
      await service.cancelSession(sessionId).catch(() => {});
    }
    const firstResponse = await firstSend;
    expect(firstResponse?.status).toBe(200);
  });
});

describe("createSessionApp websocket events route (non-upgrade requests)", () => {
  // Real upgrades are covered by the loopback integration tests below;
  // a plain HTTP GET never matches the .ws route in Elysia, so these
  // assert the guard/matcher behavior for non-upgrade requests.
  test("wrong token is 401 before any upgrade attempt", async () => {
    const { handler, service } = makeHandler();
    const { session } = await service.createSession();
    const response = await handler(
      new Request(`${BASE}/sessions/${session.id}/events?token=wrong`),
    );
    await expectProtocolError(response, 401, "unauthorized");
  });

  test("known session without upgrade headers is 404 not_found", async () => {
    const { handler, service } = makeHandler();
    const { session } = await service.createSession();
    const response = await handler(
      new Request(`${BASE}/sessions/${session.id}/events?token=${TOKEN}`),
    );
    await expectProtocolError(response, 404, "not_found");
  });

  test("unknown session without upgrade headers is 404 not_found", async () => {
    const { handler } = makeHandler();
    const response = await handler(
      new Request(`${BASE}/sessions/missing/events?token=${TOKEN}`),
    );
    await expectProtocolError(response, 404, "not_found");
  });
});

describe("request logging redaction", () => {
  test("log lines never contain the token or any query string", async () => {
    const { handler, service, logs } = makeHandler();
    const { session } = await service.createSession();

    await handler(
      new Request(
        `${BASE}/sessions/${session.id}/events?token=${TOKEN}&extra=1`,
      ),
    );
    await handler(authedRequest(`/sessions?token=${TOKEN}&foo=bar`));
    await handler(new Request(`${BASE}/sessions`));

    expect(logs.length).toBeGreaterThanOrEqual(3);
    for (const line of logs) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain("?");
      expect(line).not.toContain("token=");
      expect(line).toMatch(/^[A-Z]+ \/[^ ]* \d{3}$/);
    }
  });
});

describe("startSessionServer integration (loopback port 0)", () => {
  test("fetch create+send works with Bearer; unauthenticated fetch is 401", async () => {
    const { dir, stateFilePath } = makeTempState();
    const { server, logs } = await startTestServer(stateFilePath);
    try {
      expect(server.hostname).toBe("127.0.0.1");
      expect(server.port).toBeGreaterThan(0);
      expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
      expect(logs).toContain(`anon serve listening on ${server.url}`);

      const unauthenticated = await fetch(`${server.url}/sessions`);
      expect(unauthenticated.status).toBe(401);

      const createdResponse = await fetch(`${server.url}/sessions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "Integration" }),
      });
      expect(createdResponse.status).toBe(200);
      const createdBody: unknown = await createdResponse.json();
      if (
        typeof createdBody !== "object" ||
        createdBody === null ||
        !("session" in createdBody)
      ) {
        throw new Error("expected a session in create response");
      }
      const sessionId = (createdBody as { session: { id: string } }).session.id;

      const sentResponse = await fetch(
        `${server.url}/sessions/${sessionId}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "hello over http" }),
        },
      );
      expect(sentResponse.status).toBe(200);
      const sentBody: unknown = await sentResponse.json();
      expect(sentBody).toEqual({ sessionId });

      for (const line of logs) {
        expect(line).not.toContain(TOKEN);
        expect(line).not.toContain("?");
      }
    } finally {
      await server.stop();
      cleanupDir(dir);
    }
  });

  test("WebSocket receives ProtocolEvents published during a send", async () => {
    const { dir, stateFilePath } = makeTempState();
    const { server, logs } = await startTestServer(stateFilePath);
    let socket: WebSocket | undefined;
    try {
      const createdResponse = await fetch(`${server.url}/sessions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const createdBody: unknown = await createdResponse.json();
      if (
        typeof createdBody !== "object" ||
        createdBody === null ||
        !("session" in createdBody)
      ) {
        throw new Error("expected a session in create response");
      }
      const sessionId = (createdBody as { session: { id: string } }).session.id;

      const rawMessages: string[] = [];
      socket = new WebSocket(
        `${server.url.replace("http://", "ws://")}/sessions/${sessionId}/events?token=${TOKEN}`,
      );
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          rawMessages.push(event.data);
        }
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => {
            reject(new Error("websocket did not open in time"));
          },
          3000,
        );
        socket?.addEventListener("open", () => {
          clearTimeout(timer);
          resolve();
        });
        socket?.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("websocket errored before opening"));
        });
      });

      const sentResponse = await fetch(
        `${server.url}/sessions/${sessionId}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "stream please" }),
        },
      );
      expect(sentResponse.status).toBe(200);
      await sentResponse.json();

      await waitFor(
        () => rawMessages.length >= 2,
        "two websocket events from the send",
      );

      const events: unknown[] = rawMessages.map((raw) => JSON.parse(raw) as unknown);
      for (const event of events) {
        expect(isProtocolEvent(event)).toBe(true);
      }
      expect(events.map((event) => (event as ProtocolEvent).type)).toEqual([
        "assistant.delta",
        "assistant.completed",
      ]);
      const completed = events[1] as ProtocolEvent;
      if (completed.type === "assistant.completed") {
        expect(completed.text).toBe("echo: stream please");
      } else {
        throw new Error("expected assistant.completed as second websocket event");
      }
      expect(logs).toContain(`GET /sessions/${sessionId}/events 101`);
    } finally {
      socket?.close();
      await server.stop();
      cleanupDir(dir);
    }
  });

  test("WebSocket with a wrong token never opens", async () => {
    const { dir, stateFilePath } = makeTempState();
    const { server } = await startTestServer(stateFilePath);
    let socket: WebSocket | undefined;
    try {
      const createdResponse = await fetch(`${server.url}/sessions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const createdBody: unknown = await createdResponse.json();
      if (
        typeof createdBody !== "object" ||
        createdBody === null ||
        !("session" in createdBody)
      ) {
        throw new Error("expected a session in create response");
      }
      const sessionId = (createdBody as { session: { id: string } }).session.id;

      socket = new WebSocket(
        `${server.url.replace("http://", "ws://")}/sessions/${sessionId}/events?token=wrong-token`,
      );
      const opened = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          resolve(false);
        }, 3000);
        socket?.addEventListener("open", () => {
          clearTimeout(timer);
          resolve(true);
        });
        socket?.addEventListener("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
        socket?.addEventListener("close", () => {
          clearTimeout(timer);
          resolve(false);
        });
      });
      expect(opened).toBe(false);
    } finally {
      socket?.close();
      await server.stop();
      cleanupDir(dir);
    }
  });

  test("WebSocket with replay=1 replays stored events after connect", async () => {
    const { dir, stateFilePath } = makeTempState();
    const { server } = await startTestServer(stateFilePath);
    let socket: WebSocket | undefined;
    try {
      const createdResponse = await fetch(`${server.url}/sessions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const createdBody: unknown = await createdResponse.json();
      if (
        typeof createdBody !== "object" ||
        createdBody === null ||
        !("session" in createdBody)
      ) {
        throw new Error("expected a session in create response");
      }
      const sessionId = (createdBody as { session: { id: string } }).session.id;

      const sentResponse = await fetch(
        `${server.url}/sessions/${sessionId}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "replay please" }),
        },
      );
      expect(sentResponse.status).toBe(200);
      await sentResponse.json();

      const rawMessages: string[] = [];
      socket = new WebSocket(
        `${server.url.replace("http://", "ws://")}/sessions/${sessionId}/events?token=${TOKEN}&replay=1`,
      );
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          rawMessages.push(event.data);
        }
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => {
            reject(new Error("websocket did not open in time"));
          },
          3000,
        );
        socket?.addEventListener("open", () => {
          clearTimeout(timer);
          resolve();
        });
        socket?.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("websocket errored before opening"));
        });
      });

      await waitFor(
        () => rawMessages.length >= 3,
        "three replayed websocket events",
      );
      const events: unknown[] = rawMessages.map((raw) => JSON.parse(raw) as unknown);
      for (const event of events) {
        expect(isProtocolEvent(event)).toBe(true);
      }
      expect(events.map((event) => (event as ProtocolEvent).type)).toEqual([
        "session.created",
        "assistant.delta",
        "assistant.completed",
      ]);
    } finally {
      socket?.close();
      await server.stop();
      cleanupDir(dir);
    }
  });

  test("WebSocket for an unknown session never opens", async () => {
    const { dir, stateFilePath } = makeTempState();
    const { server } = await startTestServer(stateFilePath);
    let socket: WebSocket | undefined;
    try {
      socket = new WebSocket(
        `${server.url.replace("http://", "ws://")}/sessions/missing/events?token=${TOKEN}`,
      );
      const opened = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          resolve(false);
        }, 3000);
        socket?.addEventListener("open", () => {
          clearTimeout(timer);
          resolve(true);
        });
        socket?.addEventListener("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
        socket?.addEventListener("close", () => {
          clearTimeout(timer);
          resolve(false);
        });
      });
      expect(opened).toBe(false);
    } finally {
      socket?.close();
      await server.stop();
      cleanupDir(dir);
    }
  });

  test("stop() shuts the server down (subsequent fetch rejects)", async () => {
    const { dir, stateFilePath } = makeTempState();
    const { server } = await startTestServer(stateFilePath);
    try {
      const listed = await fetch(`${server.url}/sessions`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      expect(listed.status).toBe(200);
      await listed.json();

      await server.stop();
      await expect(
        fetch(`${server.url}/sessions`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        }),
      ).rejects.toThrow();
    } finally {
      await server.stop();
      cleanupDir(dir);
    }
  });

  test("default runner (no composition injected) fails sends without throwing", async () => {
    const { dir, stateFilePath } = makeTempState();
    const server = await startSessionServer({
      port: 0,
      token: TOKEN,
      stateFilePath,
      logger: () => {},
    });
    try {
      const createdResponse = await fetch(`${server.url}/sessions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      const createdBody: unknown = await createdResponse.json();
      if (
        typeof createdBody !== "object" ||
        createdBody === null ||
        !("session" in createdBody)
      ) {
        throw new Error("expected a session in create response");
      }
      const sessionId = (createdBody as { session: { id: string } }).session.id;

      const sentResponse = await fetch(
        `${server.url}/sessions/${sessionId}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ content: "anyone there?" }),
        },
      );
      // SessionService resolves {sessionId} whatever the runner status;
      // the embedded runner result is a failed run, not an HTTP error.
      expect(sentResponse.status).toBe(200);
      const sentBody: unknown = await sentResponse.json();
      expect(sentBody).toEqual({ sessionId });
    } finally {
      await server.stop();
      cleanupDir(dir);
    }
  });

  test("non-loopback hostname throws", async () => {
    const { dir, stateFilePath } = makeTempState();
    try {
      await expect(
        startSessionServer({
          hostname: "0.0.0.0",
          port: 0,
          token: TOKEN,
          stateFilePath,
          logger: () => {},
        }),
      ).rejects.toThrow(/127\.0\.0\.1/);
    } finally {
      cleanupDir(dir);
    }
  });
});

describe("single instance state file", () => {
  test("live pid in the state file rejects with ServerAlreadyRunningError", async () => {
    const { dir, stateFilePath } = makeTempState();
    try {
      writeFileSync(
        stateFilePath,
        JSON.stringify({ pid: process.pid, port: 54321, startedAt: new Date().toISOString() }),
        "utf8",
      );
      let caught: unknown;
      try {
        await startSessionServer({
          port: 0,
          token: TOKEN,
          runner: stubRunner,
          stateFilePath,
          logger: () => {},
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ServerAlreadyRunningError);
      if (caught instanceof ServerAlreadyRunningError) {
        expect(caught.message).toContain(String(process.pid));
        expect(caught.message).toContain("54321");
        expect(caught.message).not.toContain(TOKEN);
        expect(caught.pid).toBe(process.pid);
        expect(caught.port).toBe(54321);
      }
    } finally {
      cleanupDir(dir);
    }
  });

  test("dead pid starts, overwrites state with pid/port/token, stop removes it", async () => {
    const { dir, stateFilePath } = makeTempState();
    let server: RunningServer | undefined;
    try {
      writeFileSync(
        stateFilePath,
        JSON.stringify({ pid: 2147483647, port: 54321 }),
        "utf8",
      );
      server = await startSessionServer({
        port: 0,
        token: TOKEN,
        runner: stubRunner,
        stateFilePath,
        logger: () => {},
      });

      expect(existsSync(stateFilePath)).toBe(true);
      const contents = readFileSync(stateFilePath, "utf8");
      const parsed: unknown = JSON.parse(contents);
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error("expected state file to contain a JSON object");
      }
      const record = parsed as Record<string, unknown>;
      expect(record["pid"]).toBe(process.pid);
      expect(record["port"]).toBe(server.port);
      expect(record["token"]).toBe(TOKEN);
      expect(typeof record["startedAt"]).toBe("string");
      expect(statSync(stateFilePath).mode & 0o777).toBe(0o600);

      await server.stop();
      server = undefined;
      expect(existsSync(stateFilePath)).toBe(false);
    } finally {
      await server?.stop();
      cleanupDir(dir);
    }
  });
});

describe("parseServeArgs", () => {
  test("parses --port, --port=, --help and -h", () => {
    expect(parseServeArgs([])).toEqual({});
    expect(parseServeArgs(["--port", "8080"])).toEqual({ port: 8080 });
    expect(parseServeArgs(["--port=0"])).toEqual({ port: 0 });
    expect(parseServeArgs(["--help"])).toEqual({ help: true });
    expect(parseServeArgs(["-h"])).toEqual({ help: true });
  });

  test("rejects unknown flags, bad ports and missing values", () => {
    expect(() => parseServeArgs(["--bogus"])).toThrow(/unknown/);
    expect(() => parseServeArgs(["positional"])).toThrow(/unknown/);
    expect(() => parseServeArgs(["--host", "127.0.0.1"])).toThrow(/unknown/);
    expect(() => parseServeArgs(["--port", "abc"])).toThrow(/--port/);
    expect(() => parseServeArgs(["--port", "70000"])).toThrow(/--port/);
    expect(() => parseServeArgs(["--port", "-1"])).toThrow(/--port/);
    expect(() => parseServeArgs(["--port"])).toThrow(/--port/);
  });
});

describe("runServe", () => {
  test("--help logs usage and throws with the usage text", async () => {
    const logs: string[] = [];
    await expect(
      runServe(["--help"], {
        logger: (line) => {
          logs.push(line);
        },
      }),
    ).rejects.toThrow(/Usage: anon serve/);
    expect(logs.join("\n")).toContain("Usage: anon serve");
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  test("delegates to the injected start with the parsed port", async () => {
    const seen: unknown[] = [];
    const fakeServer: RunningServer = {
      hostname: "127.0.0.1",
      port: 4321,
      token: TOKEN,
      url: "http://127.0.0.1:4321",
      stop: async (): Promise<void> => {},
    };
    const result = await runServe(["--port", "4321"], {
      logger: () => {},
      start: async (options) => {
        seen.push(options);
        return fakeServer;
      },
    });
    expect(result).toBe(fakeServer);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ port: 4321 });
  });
});

describe("model admin routes", () => {
  function makeAdminHandler() {
    const service = new SessionService({
      runner: async () => ({ status: "completed", text: "hi", turns: 1, toolCalls: 0 }),
    });
    let settings: Record<string, unknown> = { routerModel: "m1" };
    let models: Record<string, unknown>[] = [{ id: "m1", tags: ["fast"] }];
    const admin: ModelAdminApi = {
      getSettings: async () => ({ settings: settings as never, path: "/x/settings.json" }),
      saveSettings: async (input) => {
        const candidate = input as { defaultEffort?: unknown };
        if (candidate.defaultEffort !== undefined && candidate.defaultEffort !== "high") {
          throw new AnonSettingsError(["defaultEffort must be one of: low, medium, high, xhigh, max"]);
        }
        settings = input as Record<string, unknown>;
        return settings as never;
      },
      listModels: async () => ({
        models: models as never,
        reachableModelIds: ["m1"],
        path: "/x/models.json",
      }),
      upsertModel: async (entry) => {
        const model = entry as { id: string };
        models = [...models.filter((m) => m.id !== model.id), model as never];
        return model as never;
      },
      deleteModel: async (id) => {
        const before = models.length;
        models = models.filter((m) => m.id !== id);
        return models.length < before;
      },
      listMemory: async () => [
        {
          id: "mem1",
          scopeKind: "chat",
          scopeId: "lark:oc_1",
          role: "user",
          content: "Aurora launch moved to Friday",
          createdAt: "2026-12-11T00:00:00.000Z",
          updatedAt: "2026-12-11T00:00:00.000Z",
          accessCount: 0,
        },
      ] as never,
      deleteMemory: async (id: string) => id === "mem1",
      exportMemoryMarkdown: async () => "# Long-term memory\n\n- Aurora launch moved to Friday\n",
      getChannels: async () => ({
        status: {
          telegram: { configured: true, allowChatIds: ["42"] },
          lark: { configured: false },
        },
        path: "/x/channels.json",
      }),
      saveChannels: async (input) => {
        const candidate = input as { telegram?: { botToken?: string } };
        if (candidate.telegram?.botToken === "bad-token") {
          throw new ChannelsConfigError(["telegram.botToken is required"]);
        }
        return {
          telegram: { configured: candidate.telegram !== undefined },
          lark: { configured: false },
        };
      },
    };
    const app = createSessionApp({
      service,
      token: TOKEN,
      logger: () => {},
      admin,
    });
    const handler = (request: Request): Promise<Response> => app.handle(request);
    return { handler };
  }

  const authed = (path: string, init?: RequestInit): Request =>
    new Request(`${BASE}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(init?.headers ?? {}) },
    });

  test("settings get/put round-trip and invalid effort is 400 invalid_request", async () => {
    const { handler } = makeAdminHandler();
    const got = await handler(authed("/admin/settings"));
    expect(got?.status).toBe(200);
    expect(await got?.json()).toEqual({ settings: { routerModel: "m1" }, path: "/x/settings.json" });

    const put = await handler(
      authed("/admin/settings", {
        method: "PUT",
        body: JSON.stringify({ routerModel: "m2", defaultEffort: "high" }),
      }),
    );
    expect(put?.status).toBe(200);
    expect(await put?.json()).toEqual({
      settings: { routerModel: "m2", defaultEffort: "high" },
    });

    const bad = await handler(
      authed("/admin/settings", {
        method: "PUT",
        body: JSON.stringify({ defaultEffort: "turbo" }),
      }),
    );
    expect(bad?.status).toBe(400);
    const badBody = (await bad?.json()) as { error: { code: string } };
    expect(badBody.error.code).toBe("invalid_request");

    const unauth = await handler(new Request(`${BASE}/admin/settings`));
    expect(unauth?.status).toBe(401);
  });

  test("models list/upsert/delete with id mismatch 400", async () => {
    const { handler } = makeAdminHandler();
    const list = await handler(authed("/admin/models"));
    expect(list?.status).toBe(200);
    const listBody = (await list?.json()) as { reachableModelIds: string[] };
    expect(listBody.reachableModelIds).toEqual(["m1"]);

    const upsert = await handler(
      authed("/admin/models/m2", {
        method: "PUT",
        body: JSON.stringify({ id: "m2", tags: ["cheap"], effort: "low" }),
      }),
    );
    expect(upsert?.status).toBe(200);
    expect(await upsert?.json()).toEqual({ id: "m2", tags: ["cheap"], effort: "low" });

    const mismatch = await handler(
      authed("/admin/models/m2", {
        method: "PUT",
        body: JSON.stringify({ id: "other" }),
      }),
    );
    expect(mismatch?.status).toBe(400);

    const del = await handler(authed("/admin/models/m2", { method: "DELETE" }));
    expect(await del?.json()).toEqual({ deleted: true });
    const delAgain = await handler(authed("/admin/models/m2", { method: "DELETE" }));
    expect(await delAgain?.json()).toEqual({ deleted: false });
  });

  test("memory list/export/delete routes", async () => {
    const { handler } = makeAdminHandler();
    const list = await handler(authed("/admin/memory"));
    expect(list?.status).toBe(200);
    const listBody = (await list?.json()) as { memories: { id: string }[] };
    expect(listBody.memories[0]?.id).toBe("mem1");

    const md = await handler(authed("/admin/memory.md"));
    expect(md?.status).toBe(200);
    expect(md?.headers.get("content-type")).toContain("text/markdown");
    expect(await md?.text()).toContain("Aurora launch moved to Friday");

    const scopedBad = await handler(authed("/admin/memory?scopeKind=chat"));
    expect(scopedBad?.status).toBe(400);

    const del = await handler(authed("/admin/memory/mem1", { method: "DELETE" }));
    expect(await del?.json()).toEqual({ deleted: true });
    const delMissing = await handler(authed("/admin/memory/nope", { method: "DELETE" }));
    expect(await delMissing?.json()).toEqual({ deleted: false });
  });

  test("channels get/put routes return secret-free status", async () => {
    const { handler } = makeAdminHandler();
    const got = await handler(authed("/admin/channels"));
    expect(got?.status).toBe(200);
    const gotBody = await got?.json();
    expect(gotBody).toEqual({
      status: {
        telegram: { configured: true, allowChatIds: ["42"] },
        lark: { configured: false },
      },
      path: "/x/channels.json",
    });
    expect(JSON.stringify(gotBody)).not.toContain("botToken");

    const put = await handler(
      authed("/admin/channels", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ telegram: { botToken: "123:abc", allowUserIds: ["7"] } }),
      }),
    );
    expect(put?.status).toBe(200);
    expect(await put?.json()).toEqual({
      status: { telegram: { configured: true }, lark: { configured: false } },
    });

    const unauth = await handler(new Request(`${BASE}/admin/channels`));
    expect(unauth?.status).toBe(401);
  });

  test("admin routes 404 when no admin is configured", async () => {
    const service = new SessionService({
      runner: async () => ({ status: "completed", text: "hi", turns: 1, toolCalls: 0 }),
    });
    const app = createSessionApp({ service, token: TOKEN, logger: () => {} });
    const handler = (request: Request): Promise<Response> => app.handle(request);
    const res = await handler(authed("/admin/settings"));
    expect(res?.status).toBe(404);
  });
});
