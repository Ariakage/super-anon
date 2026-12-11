import { describe, expect, test } from "bun:test";
import { SessionClient, SessionClientError } from "../src/client/index.ts";
import type { MinimalWebSocket } from "../src/client/index.ts";
import type { ProtocolEvent, Session } from "../src/protocol/index.ts";

const BASE_URL = "http://127.0.0.1:12345";
const TOKEN = "secret-token";

const session: Session = {
  id: "ses-1",
  title: "Investigation",
  status: "active",
  createdAt: "2026-12-11T00:00:00.000Z",
  updatedAt: "2026-12-11T00:00:00.000Z",
};

const validEvent: ProtocolEvent = {
  eventId: "evt-1",
  sessionId: "ses-1",
  sequence: 0,
  timestamp: "2026-12-11T00:00:00.000Z",
  type: "assistant.delta",
  text: "hello",
};

interface CapturedCall {
  url: string;
  init: RequestInit;
}

type Listener = (event: never) => void;

class FakeWebSocket implements MinimalWebSocket {
  readonly url: string;
  closed = false;
  readyState = 1;
  closeCalls = 0;
  readonly #listeners = new Map<string, Set<Listener>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(
    type: "message" | "error" | "close",
    listener: (event: never) => void,
  ): void {
    let listeners = this.#listeners.get(type);
    if (listeners === undefined) {
      listeners = new Set();
      this.#listeners.set(type, listeners);
    }
    listeners.add(listener);
  }

  removeEventListener(
    type: "message" | "error" | "close",
    listener: (event: never) => void,
  ): void {
    this.#listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closeCalls += 1;
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.readyState = 3;
    this.#emit("close", { code: 1000, reason: "" });
  }

  pushMessage(data: string): void {
    this.#emit("message", { data });
  }

  pushEvent(event: unknown): void {
    this.pushMessage(JSON.stringify(event));
  }

  pushError(error: unknown): void {
    this.#emit("error", error);
  }

  closeFromServer(): void {
    this.closed = true;
    this.readyState = 3;
    this.#emit("close", { code: 1000, reason: "" });
  }

  #emit(type: string, event: unknown): void {
    const listeners = this.#listeners.get(type);
    if (listeners === undefined) {
      return;
    }
    for (const listener of [...listeners]) {
      listener(event as never);
    }
  }
}

function headerValue(init: RequestInit, name: string): string | undefined {
  const headers: unknown = init.headers;
  if (headers === undefined) {
    return undefined;
  }
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (entry[0]?.toLowerCase() === name.toLowerCase()) {
        return entry[1];
      }
    }
    return undefined;
  }
  const record = headers as Record<string, string>;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      return value;
    }
  }
  return undefined;
}

function fakeFetch(calls: CapturedCall[], respond: (call: CapturedCall) => Response): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call: CapturedCall = { url, init: init ?? {} };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeClient(
  respond: (call: CapturedCall) => Response,
  options?: { baseUrl?: string; token?: string },
): { client: SessionClient; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const client = new SessionClient({
    baseUrl: options?.baseUrl ?? BASE_URL,
    token: options?.token ?? TOKEN,
    fetchFn: fakeFetch(calls, respond),
  });
  return { client, calls };
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

function makeWebSocketClient(options?: { baseUrl?: string; token?: string }): {
  client: SessionClient;
  sockets: FakeWebSocket[];
} {
  const sockets: FakeWebSocket[] = [];
  const client = new SessionClient({
    baseUrl: options?.baseUrl ?? BASE_URL,
    token: options?.token ?? TOKEN,
    webSocketFactory: (url: string): MinimalWebSocket => {
      const socket = new FakeWebSocket(url);
      sockets.push(socket);
      return socket;
    },
  });
  return { client, sockets };
}

describe("SessionClient constructor", () => {
  test("rejects an empty baseUrl", () => {
    expect(() => new SessionClient({ baseUrl: "", token: TOKEN })).toThrow(TypeError);
    expect(() => new SessionClient({ baseUrl: "   ", token: TOKEN })).toThrow(TypeError);
  });

  test("rejects an empty token", () => {
    expect(() => new SessionClient({ baseUrl: BASE_URL, token: "" })).toThrow(TypeError);
    expect(() => new SessionClient({ baseUrl: BASE_URL, token: "  " })).toThrow(TypeError);
  });

  test("strips a trailing slash from the base URL", async () => {
    const { client, calls } = makeClient(
      () => jsonResponse({ sessions: [] }),
      { baseUrl: `${BASE_URL}/` },
    );
    await client.listSessions();
    expect(calls[0]?.url).toBe(`${BASE_URL}/sessions`);
  });
});

describe("SessionClient HTTP methods", () => {
  test("createSession POSTs the request with auth and JSON headers", async () => {
    const { client, calls } = makeClient(() => jsonResponse({ session }));
    const result = await client.createSession({ title: "Investigation" });

    expect(result).toEqual({ session });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE_URL}/sessions`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(headerValue(calls[0]?.init ?? {}, "Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headerValue(calls[0]?.init ?? {}, "Content-Type")).toBe("application/json");
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ title: "Investigation" });
  });

  test("createSession without a request sends an empty JSON object", async () => {
    const { client, calls } = makeClient(() => jsonResponse({ session }));
    await client.createSession();
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({});
  });

  test("listSessions GETs /sessions with auth and no body", async () => {
    const { client, calls } = makeClient(() => jsonResponse({ sessions: [session] }));
    const result = await client.listSessions();

    expect(result).toEqual({ sessions: [session] });
    expect(calls[0]?.url).toBe(`${BASE_URL}/sessions`);
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.body).toBeUndefined();
    expect(headerValue(calls[0]?.init ?? {}, "Authorization")).toBe(`Bearer ${TOKEN}`);
  });

  test("sendMessage POSTs to the encoded session path and forwards the signal", async () => {
    const { client, calls } = makeClient(() => jsonResponse({ sessionId: "ses 1/x" }));
    const controller = new AbortController();
    const result = await client.sendMessage(
      "ses 1/x",
      { content: "hello" },
      { signal: controller.signal },
    );

    expect(result).toEqual({ sessionId: "ses 1/x" });
    expect(calls[0]?.url).toBe(`${BASE_URL}/sessions/ses%201%2Fx/messages`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(headerValue(calls[0]?.init ?? {}, "Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({ content: "hello" });
    expect(calls[0]?.init.signal).toBe(controller.signal);
  });

  test("cancelSession POSTs with no body", async () => {
    const { client, calls } = makeClient(() =>
      jsonResponse({ sessionId: "ses-1", cancelled: true }),
    );
    const result = await client.cancelSession("ses-1");

    expect(result).toEqual({ sessionId: "ses-1", cancelled: true });
    expect(calls[0]?.url).toBe(`${BASE_URL}/sessions/ses-1/cancel`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBeUndefined();
    expect(headerValue(calls[0]?.init ?? {}, "Authorization")).toBe(`Bearer ${TOKEN}`);
  });

  test("getSessionState GETs the encoded session path", async () => {
    const body = { session, busy: true, activeWorkItemIds: ["work-1"] };
    const { client, calls } = makeClient(() => jsonResponse(body));
    const result = await client.getSessionState("ses 1");

    expect(result).toEqual(body);
    expect(calls[0]?.url).toBe(`${BASE_URL}/sessions/ses%201`);
    expect(calls[0]?.init.method).toBe("GET");
    expect(headerValue(calls[0]?.init ?? {}, "Authorization")).toBe(`Bearer ${TOKEN}`);
  });

  test("maps a ProtocolError body to SessionClientError status, code, and message", async () => {
    const { client } = makeClient(() =>
      jsonResponse({ error: { code: "not_found", message: "no such session" } }, 404),
    );
    const error = await captureError(client.getSessionState("missing"));
    expect(error).toBeInstanceOf(SessionClientError);
    const clientError = error as SessionClientError;
    expect(clientError.status).toBe(404);
    expect(clientError.code).toBe("not_found");
    expect(clientError.message).toBe("no such session");
  });

  test("maps a plain-text error body to SessionClientError with status and excerpt", async () => {
    const { client } = makeClient(() => new Response("boom happened", { status: 500 }));
    const error = await captureError(client.listSessions());
    expect(error).toBeInstanceOf(SessionClientError);
    const clientError = error as SessionClientError;
    expect(clientError.status).toBe(500);
    expect(clientError.code).toBeUndefined();
    expect(clientError.message).toContain("boom happened");
  });

  test("wraps a fetch rejection preserving the cause", async () => {
    const cause = new Error("connection refused");
    const client = new SessionClient({
      baseUrl: BASE_URL,
      token: TOKEN,
      fetchFn: (async (): Promise<Response> => {
        throw cause;
      }) as unknown as typeof fetch,
    });
    const error = await captureError(client.listSessions());
    expect(error).toBeInstanceOf(SessionClientError);
    expect((error as SessionClientError).message).toBe("connection refused");
    expect((error as { cause?: unknown }).cause).toBe(cause);
  });

  test("rejects a success body that is not a JSON object", async () => {
    const { client } = makeClient(() => jsonResponse(["not", "an", "object"]));
    const error = await captureError(client.listSessions());
    expect(error).toBeInstanceOf(SessionClientError);
    expect((error as SessionClientError).status).toBe(200);
  });
});

describe("SessionClient subscribeEvents", () => {
  test("opens the events URL with the token encoded and delivers valid events", async () => {
    const { client, sockets } = makeWebSocketClient({ token: "t o&k" });
    const events: ProtocolEvent[] = [];
    const subscription = client.subscribeEvents("ses 1", (event) => {
      events.push(event);
    });

    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.url).toBe(
      "ws://127.0.0.1:12345/sessions/ses%201/events?token=t%20o%26k",
    );

    sockets[0]?.pushEvent(validEvent);
    expect(events).toEqual([validEvent]);

    await subscription.unsubscribe();
  });

  test("routes invalid JSON and schema-invalid events to onError and keeps listening", async () => {
    const { client, sockets } = makeWebSocketClient();
    const events: ProtocolEvent[] = [];
    const errors: unknown[] = [];
    const subscription = client.subscribeEvents(
      "ses-1",
      (event) => {
        events.push(event);
      },
      {
        onError: (error) => {
          errors.push(error);
        },
      },
    );
    const socket = sockets[0] as FakeWebSocket;

    socket.pushMessage("{not json");
    socket.pushEvent({ type: "unknown.event" });
    socket.pushEvent(validEvent);

    expect(errors).toHaveLength(2);
    expect(errors[0]).toBeInstanceOf(Error);
    expect(events).toEqual([validEvent]);

    await subscription.unsubscribe();
  });

  test("routes socket errors to onError", async () => {
    const { client, sockets } = makeWebSocketClient();
    const errors: unknown[] = [];
    const subscription = client.subscribeEvents("ses-1", () => {}, {
      onError: (error) => {
        errors.push(error);
      },
    });
    const socketError = { message: "socket blew up" };
    sockets[0]?.pushError(socketError);
    expect(errors).toEqual([socketError]);

    await subscription.unsubscribe();
  });

  test("unsubscribe closes the socket, stops delivery, and is idempotent", async () => {
    const { client, sockets } = makeWebSocketClient();
    const events: ProtocolEvent[] = [];
    const subscription = client.subscribeEvents("ses-1", (event) => {
      events.push(event);
    });
    const socket = sockets[0] as FakeWebSocket;

    socket.pushEvent(validEvent);
    await subscription.unsubscribe();

    expect(socket.closed).toBe(true);
    expect(socket.closeCalls).toBe(1);

    socket.pushEvent(validEvent);
    expect(events).toHaveLength(1);

    await subscription.unsubscribe();
    expect(socket.closeCalls).toBe(1);
  });

  test("an abort signal unsubscribes", async () => {
    const { client, sockets } = makeWebSocketClient();
    const controller = new AbortController();
    const events: ProtocolEvent[] = [];
    const subscription = client.subscribeEvents(
      "ses-1",
      (event) => {
        events.push(event);
      },
      { signal: controller.signal },
    );
    const socket = sockets[0] as FakeWebSocket;

    controller.abort();
    expect(socket.closed).toBe(true);

    socket.pushEvent(validEvent);
    expect(events).toHaveLength(0);

    await subscription.unsubscribe();
  });

  test("replay option appends replay=1 to the events URL", async () => {
    const { client, sockets } = makeWebSocketClient();
    const subscription = client.subscribeEvents("ses-1", () => {}, { replay: true });
    expect(sockets[0]?.url).toContain("replay=1");
    await subscription.unsubscribe();
  });

  test("unsubscribe resolves immediately after a server-initiated close", async () => {
    const { client, sockets } = makeWebSocketClient();
    const subscription = client.subscribeEvents("ses-1", () => {});
    const socket = sockets[0] as FakeWebSocket;

    socket.closeFromServer();
    await subscription.unsubscribe();
    expect(socket.closeCalls).toBe(0);
  });

  test("default fetch binding survives detached invocation (browser illegal-invocation regression)", async () => {
    const originalFetch = globalThis.fetch;
    let clientRef: SessionClient | undefined;
    // Browsers throw "Illegal invocation" when window.fetch runs with a
    // receiver that is not the global object; simulate that here.
    const receiverSensitiveFetch = function (this: unknown) {
      if (this === clientRef) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      return Promise.resolve(
        new Response(JSON.stringify({ sessions: [session] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    } as unknown as typeof fetch;
    globalThis.fetch = receiverSensitiveFetch;
    try {
      const client = new SessionClient({ baseUrl: BASE_URL, token: TOKEN });
      clientRef = client;
      const result = await client.listSessions();
      expect(result.sessions).toEqual([session]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("admin methods map to routes with bodies", async () => {
    const { client, calls } = makeClient((call) => {
      if (call.url.endsWith("/admin/settings")) {
        return call.init.method === "PUT"
          ? jsonResponse({ settings: { routerModel: "m1" } })
          : jsonResponse({ settings: { routerModel: "m1" }, path: "/x/settings.json" });
      }
      if (call.url === `${BASE_URL}/admin/models`) {
        return jsonResponse({ models: [], reachableModelIds: ["m1"], path: "/x/models.json" });
      }
      if (call.url.endsWith("/admin/models/m1")) {
        return call.init.method === "DELETE"
          ? jsonResponse({ deleted: true })
          : jsonResponse({ id: "m1", tags: ["fast"] });
      }
      return jsonResponse({}, 404);
    });

    expect(await client.getSettings()).toEqual({
      settings: { routerModel: "m1" },
      path: "/x/settings.json",
    });
    expect(await client.saveSettings({ routerModel: "m1" })).toEqual({
      settings: { routerModel: "m1" },
    });
    expect((await client.listModels()).reachableModelIds).toEqual(["m1"]);
    expect(await client.upsertModel({ id: "m1", tags: ["fast"] })).toEqual({
      id: "m1",
      tags: ["fast"],
    });
    expect(await client.deleteModel("m1")).toEqual({ deleted: true });

    expect(calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([
      `GET ${BASE_URL}/admin/settings`,
      `PUT ${BASE_URL}/admin/settings`,
      `GET ${BASE_URL}/admin/models`,
      `PUT ${BASE_URL}/admin/models/m1`,
      `DELETE ${BASE_URL}/admin/models/m1`,
    ]);
    expect(calls[1]?.init.body).toBe(JSON.stringify({ routerModel: "m1" }));
  });
});
