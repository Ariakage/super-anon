import { describe, expect, test } from "bun:test";
import { SessionClient } from "../src/client/index.ts";
import {
  LarkAdapter,
  createSessionClientBridge,
  parseLarkEvent,
} from "../src/channels/index.ts";
import type {
  ChannelAdapterContext,
  ChannelBridge,
  InboundMessage,
  LarkRestClient,
  LarkWsFactory,
  LarkWsHandle,
} from "../src/channels/index.ts";

const APP_ID = "cli_0123456789abcdef";
const APP_SECRET = "TEST-SECRET-must-never-be-logged";

/** The Lark adapter only calls `handleInbound`; the bridge is unused here. */
const unusedBridge: ChannelBridge = {
  createSession: () => Promise.reject(new Error("unused")),
  send: () => Promise.reject(new Error("unused")),
  subscribe: () => (): void => undefined,
  getState: () => Promise.reject(new Error("unused")),
  cancel: () => Promise.reject(new Error("unused")),
};

interface RawOverrides {
  chatType?: string;
  messageType?: string;
  content?: string;
  rootId?: string;
  mentions?: unknown;
  messageId?: string;
  chatId?: string;
}

/** The webhook-shaped raw event: `{ event: { sender, message } }`. */
function rawTextEvent(overrides: RawOverrides = {}): unknown {
  return {
    event: {
      sender: {
        sender_id: { open_id: "ou_sender1", user_id: "user1" },
        sender_type: "user",
      },
      message: {
        message_id: overrides.messageId ?? "om_msg1",
        chat_id: overrides.chatId ?? "oc_chat1",
        chat_type: overrides.chatType ?? "p2p",
        message_type: overrides.messageType ?? "text",
        content: overrides.content ?? JSON.stringify({ text: "hello anon" }),
        ...(overrides.rootId !== undefined ? { root_id: overrides.rootId } : {}),
        ...(overrides.mentions !== undefined
          ? { mentions: overrides.mentions }
          : {}),
      },
    },
  };
}

describe("parseLarkEvent", () => {
  test("parses a DM text message", () => {
    const msg = parseLarkEvent(rawTextEvent(), APP_ID);
    expect(msg?.platform).toBe("lark");
    expect(msg?.chatId).toBe("oc_chat1");
    expect(msg?.senderId).toBe("ou_sender1");
    expect(msg?.text).toBe("hello anon");
    expect(msg?.messageId).toBe("om_msg1");
    expect(msg?.mentionedBot).toBe(false);
    expect(msg?.isGroup).toBe(false);
    expect(msg?.topicId).toBeUndefined();
  });

  test("parses a group @bot mention and replaces the placeholder with @name", () => {
    const msg = parseLarkEvent(
      rawTextEvent({
        chatType: "group",
        content: JSON.stringify({ text: "@_user_1 hello there" }),
        mentions: [
          { key: "@_user_1", id: { app_id: APP_ID }, name: "Anon Bot" },
        ],
      }),
      APP_ID,
    );
    expect(msg?.mentionedBot).toBe(true);
    expect(msg?.isGroup).toBe(true);
    expect(msg?.text).toBe("@Anon Bot hello there");
  });

  test("a group mention of someone else is not a bot mention", () => {
    const msg = parseLarkEvent(
      rawTextEvent({
        chatType: "group",
        content: JSON.stringify({ text: "@_user_1 hi" }),
        mentions: [
          { key: "@_user_1", id: { open_id: "ou_someone_else" }, name: "Ada" },
        ],
      }),
      APP_ID,
    );
    expect(msg?.mentionedBot).toBe(false);
    expect(msg?.isGroup).toBe(true);
    expect(msg?.text).toBe("@Ada hi");
  });

  test("a mention without a name removes the placeholder token", () => {
    const msg = parseLarkEvent(
      rawTextEvent({
        chatType: "group",
        content: JSON.stringify({ text: "hi @_user_2 !" }),
        mentions: [{ key: "@_user_2", id: { open_id: "ou_x" } }],
      }),
      APP_ID,
    );
    expect(msg?.mentionedBot).toBe(false);
    expect(msg?.text).toBe("hi  !");
  });

  test("root_id becomes the topic id", () => {
    const msg = parseLarkEvent(rawTextEvent({ rootId: "om_root1" }), APP_ID);
    expect(msg?.topicId).toBe("om_root1");
  });

  test("accepts the flattened shape the SDK EventDispatcher hands handlers", () => {
    const raw = {
      sender: {
        sender_id: { open_id: "ou_sender9" },
        sender_type: "user",
      },
      message: {
        message_id: "om_flat1",
        chat_id: "oc_flat",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "flat hello" }),
      },
    };
    const msg = parseLarkEvent(raw, APP_ID);
    expect(msg?.messageId).toBe("om_flat1");
    expect(msg?.senderId).toBe("ou_sender9");
    expect(msg?.text).toBe("flat hello");
  });

  test("sender id falls back open_id -> user_id -> unknown", () => {
    const withUserId = {
      event: {
        sender: { sender_id: { user_id: "user9" }, sender_type: "user" },
        message: {
          message_id: "om_1",
          chat_id: "oc_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "x" }),
        },
      },
    };
    expect(parseLarkEvent(withUserId, APP_ID)?.senderId).toBe("user9");

    const withNeither = {
      event: {
        sender: { sender_id: {}, sender_type: "user" },
        message: {
          message_id: "om_1",
          chat_id: "oc_1",
          chat_type: "p2p",
          message_type: "text",
          content: JSON.stringify({ text: "x" }),
        },
      },
    };
    expect(parseLarkEvent(withNeither, APP_ID)?.senderId).toBe("unknown");
  });

  test("non-text messages are dropped", () => {
    expect(
      parseLarkEvent(rawTextEvent({ messageType: "image" }), APP_ID),
    ).toBeUndefined();
    expect(
      parseLarkEvent(rawTextEvent({ messageType: "post" }), APP_ID),
    ).toBeUndefined();
  });

  test("malformed content is dropped", () => {
    expect(
      parseLarkEvent(rawTextEvent({ content: "not-json{" }), APP_ID),
    ).toBeUndefined();
    expect(
      parseLarkEvent(
        rawTextEvent({ content: JSON.stringify({ no_text: 1 }) }),
        APP_ID,
      ),
    ).toBeUndefined();
    expect(
      parseLarkEvent(
        rawTextEvent({ content: JSON.stringify({ text: 42 }) }),
        APP_ID,
      ),
    ).toBeUndefined();
  });

  test("missing ids or content are dropped", () => {
    expect(
      parseLarkEvent(rawTextEvent({ messageId: "" }), APP_ID),
    ).toBeUndefined();
    expect(
      parseLarkEvent(rawTextEvent({ chatId: "" }), APP_ID),
    ).toBeUndefined();
    expect(parseLarkEvent(null, APP_ID)).toBeUndefined();
    expect(parseLarkEvent("nope", APP_ID)).toBeUndefined();
    expect(parseLarkEvent({}, APP_ID)).toBeUndefined();
    expect(parseLarkEvent({ event: { message: {} } }, APP_ID)).toBeUndefined();
  });
});

class FakeWs implements LarkWsHandle {
  startCalls = 0;
  stopCalls = 0;
  failStart = false;

  start(): Promise<void> {
    this.startCalls += 1;
    return this.failStart
      ? Promise.reject(new Error("ws start boom"))
      : Promise.resolve();
  }

  stop(): Promise<void> {
    this.stopCalls += 1;
    return Promise.resolve();
  }
}

class FakeRest implements LarkRestClient {
  readonly calls: { messageId: string; text: string }[] = [];

  replyMessage(messageId: string, text: string): Promise<void> {
    this.calls.push({ messageId, text });
    return Promise.resolve();
  }
}

interface FakeWsHarness {
  factory: LarkWsFactory;
  ws: FakeWs;
  factoryCalls: () => number;
  emit(raw: unknown): void;
}

function fakeWsHarness(): FakeWsHarness {
  const ws = new FakeWs();
  let captured: { onEvent(raw: unknown): void } | undefined;
  let calls = 0;
  const factory: LarkWsFactory = (handlers) => {
    calls += 1;
    captured = handlers;
    return ws;
  };
  return {
    factory,
    ws,
    factoryCalls: () => calls,
    emit: (raw: unknown): void => {
      captured?.onEvent(raw);
    },
  };
}

function fakeCtx(
  handleInbound?: (msg: InboundMessage) => Promise<void>,
): { ctx: ChannelAdapterContext; received: InboundMessage[] } {
  const received: InboundMessage[] = [];
  const ctx: ChannelAdapterContext = {
    bridge: unusedBridge,
    handleInbound: (msg) => {
      received.push(msg);
      return handleInbound !== undefined
        ? handleInbound(msg)
        : Promise.resolve();
    },
  };
  return { ctx, received };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function makeAdapter(
  overrides: {
    ws?: FakeWsHarness;
    rest?: FakeRest;
    logger?: (line: string) => void;
    maxMessageLength?: number;
  } = {},
): {
  adapter: LarkAdapter;
  ws: FakeWsHarness;
  rest: FakeRest;
} {
  const ws = overrides.ws ?? fakeWsHarness();
  const rest = overrides.rest ?? new FakeRest();
  const adapter = new LarkAdapter({
    appId: APP_ID,
    appSecret: APP_SECRET,
    wsFactory: ws.factory,
    restClient: rest,
    ...(overrides.logger !== undefined ? { logger: overrides.logger } : {}),
    ...(overrides.maxMessageLength !== undefined
      ? { maxMessageLength: overrides.maxMessageLength }
      : {}),
  });
  return { adapter, ws, rest };
}

describe("LarkAdapter", () => {
  test("constructor validates credentials and defaults", () => {
    expect(() => new LarkAdapter({ appId: "", appSecret: "s" })).toThrow(
      TypeError,
    );
    expect(() => new LarkAdapter({ appId: "   ", appSecret: "s" })).toThrow(
      TypeError,
    );
    expect(() => new LarkAdapter({ appId: APP_ID, appSecret: "" })).toThrow(
      TypeError,
    );
    expect(() => new LarkAdapter({ appId: APP_ID, appSecret: "  " })).toThrow(
      TypeError,
    );

    const { adapter } = makeAdapter();
    expect(adapter.platform).toBe("lark");
    expect(adapter.maxMessageLength).toBe(4000);

    const { adapter: custom } = makeAdapter({ maxMessageLength: 1234 });
    expect(custom.maxMessageLength).toBe(1234);
  });

  test("start registers the ws factory and routes events to handleInbound", async () => {
    const { adapter, ws } = makeAdapter();
    const { ctx, received } = fakeCtx();

    await adapter.start(ctx);
    expect(ws.factoryCalls()).toBe(1);
    expect(ws.ws.startCalls).toBe(1);

    ws.emit(rawTextEvent());
    expect(received).toHaveLength(1);
    expect(received[0]?.platform).toBe("lark");
    expect(received[0]?.messageId).toBe("om_msg1");
    expect(received[0]?.text).toBe("hello anon");
    expect(received[0]?.mentionedBot).toBe(false);

    ws.emit(
      rawTextEvent({
        chatType: "group",
        messageId: "om_group1",
        content: JSON.stringify({ text: "@_user_1 ping" }),
        mentions: [
          { key: "@_user_1", id: { app_id: APP_ID }, name: "Anon Bot" },
        ],
      }),
    );
    expect(received).toHaveLength(2);
    expect(received[1]?.mentionedBot).toBe(true);
    expect(received[1]?.isGroup).toBe(true);

    // Non-text and malformed events never reach the context.
    ws.emit(rawTextEvent({ messageType: "image", messageId: "om_img" }));
    ws.emit(rawTextEvent({ content: "not-json{", messageId: "om_bad" }));
    expect(received).toHaveLength(2);

    await adapter.stop();
  });

  test("a second start does not create another ws handle", async () => {
    const { adapter, ws } = makeAdapter();
    const { ctx } = fakeCtx();
    await adapter.start(ctx);
    await adapter.start(ctx);
    expect(ws.factoryCalls()).toBe(1);
    expect(ws.ws.startCalls).toBe(1);
    await adapter.stop();
  });

  test("send replies via replyMessage with replyToId", async () => {
    const { adapter, rest } = makeAdapter();
    await adapter.send({ chatId: "oc_chat1" }, "reply text", {
      replyToId: "om_msg1",
    });
    expect(rest.calls).toEqual([{ messageId: "om_msg1", text: "reply text" }]);
  });

  test("send without replyToId throws and never calls the REST client", async () => {
    const { adapter, rest } = makeAdapter();
    let caught: unknown;
    try {
      await adapter.send({ chatId: "oc_chat1" }, "nope");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      "Lark send requires replyToId in this adapter",
    );
    await expect(adapter.send({ chatId: "oc_chat1" }, "x", {})).rejects.toThrow(
      "Lark send requires replyToId in this adapter",
    );
    expect(rest.calls).toEqual([]);
  });

  test("stop is idempotent and safe before start", async () => {
    const { adapter, ws } = makeAdapter();
    await adapter.stop();
    expect(ws.ws.stopCalls).toBe(0);

    const { ctx } = fakeCtx();
    await adapter.start(ctx);
    await adapter.stop();
    await adapter.stop();
    expect(ws.ws.stopCalls).toBe(1);
  });

  test("a failing ws start propagates and stop stays a no-op", async () => {
    const harness = fakeWsHarness();
    harness.ws.failStart = true;
    const { adapter } = makeAdapter({ ws: harness });
    const { ctx } = fakeCtx();
    await expect(adapter.start(ctx)).rejects.toThrow("ws start boom");
    await adapter.stop();
    expect(harness.ws.stopCalls).toBe(0);
  });

  test("handleInbound failures are logged with ids only, secret sanitized", async () => {
    const logs: string[] = [];
    const { adapter, ws } = makeAdapter({
      logger: (line) => logs.push(line),
    });
    const { ctx } = fakeCtx(() =>
      Promise.reject(new Error(`boom ${APP_SECRET}`)),
    );
    await adapter.start(ctx);
    ws.emit(rawTextEvent());
    await flush();
    expect(logs.length).toBeGreaterThan(0);
    const joined = logs.join("\n");
    expect(joined).toContain("om_msg1");
    expect(joined).not.toContain(APP_SECRET);
    await adapter.stop();
  });
});

describe("session client bridge memory scope", () => {
  type FetchImpl = (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;

  function asFetch(impl: FetchImpl): typeof fetch {
    return Object.assign(impl, {
      preconnect: (
        _url: string | URL,
        _options?: {
          dns?: boolean;
          tcp?: boolean;
          http?: boolean;
          https?: boolean;
        },
      ): void => {},
    });
  }

  function recordingClient(): {
    client: SessionClient;
    bodies: unknown[];
    urls: string[];
  } {
    const bodies: unknown[] = [];
    const urls: string[] = [];
    const fetchFn = asFetch(async (input, init) => {
      urls.push(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      bodies.push(
        init?.body !== undefined ? JSON.parse(String(init.body)) : undefined,
      );
      return new Response(JSON.stringify({ sessionId: "session-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const client = new SessionClient({
      baseUrl: "http://127.0.0.1:43123",
      token: "test-token",
      fetchFn,
    });
    return { client, bodies, urls };
  }

  test("send forwards memoryScope when a scope is given", async () => {
    const { client, bodies, urls } = recordingClient();
    const bridge = createSessionClientBridge(client);
    await bridge.send("session-1", "hi anon", {
      kind: "chat",
      id: "lark:oc_chat1",
    });
    expect(urls[0]).toContain("/sessions/session-1/messages");
    expect(bodies[0]).toEqual({
      content: "hi anon",
      memoryScope: { kind: "chat", id: "lark:oc_chat1" },
    });
  });

  test("send without a scope sends content only", async () => {
    const { client, bodies } = recordingClient();
    const bridge = createSessionClientBridge(client);
    await bridge.send("session-1", "hi anon");
    expect(bodies[0]).toEqual({ content: "hi anon" });
    expect(bodies[0]).not.toHaveProperty("memoryScope");
  });
});
