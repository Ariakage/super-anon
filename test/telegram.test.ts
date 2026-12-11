import { describe, expect, test } from "bun:test";
import {
  TelegramAdapter,
  parseTelegramUpdate,
} from "../src/channels/index.ts";
import type {
  ChannelAdapterContext,
  InboundMessage,
} from "../src/channels/index.ts";

const TOKEN = "TEST-TOKEN-123";
const API_BASE = "https://telegram.example.test";
const BOT = { id: 999, username: "anonbot" };

type FetchImpl = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Wrap a fake fetch so it satisfies `typeof fetch` (same pattern as model-access tests). */
function asFetch(impl: FetchImpl): typeof fetch {
  return Object.assign(impl, {
    preconnect: (
      _url: string | URL,
      _options?: { dns?: boolean; tcp?: boolean; http?: boolean; https?: boolean },
    ): void => {
      // No-op: fake fetches have nothing to preconnect to.
    },
  });
}

interface CapturedCall {
  url: string;
  init?: RequestInit;
}

type FetchHandler = (call: CapturedCall) => Response | Promise<Response>;

function urlOf(input: string | URL | Request): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}

function scriptedFetch(handlers: readonly FetchHandler[]): {
  fetchFn: typeof fetch;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  let index = 0;
  const fetchFn = asFetch(async (input, init) => {
    const call: CapturedCall = { url: urlOf(input), ...(init !== undefined ? { init } : {}) };
    calls.push(call);
    const handler: FetchHandler | undefined =
      handlers[index] ?? ((c) => hangUntilAbort(c));
    index += 1;
    return handler(call);
  });
  return { fetchFn, calls };
}

function makeAbortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

/** A fetch that never resolves until its signal aborts (a long poll in flight). */
function hangUntilAbort(call: CapturedCall): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = call.init?.signal;
    if (signal?.aborted === true) {
      reject(makeAbortError());
      return;
    }
    signal?.addEventListener(
      "abort",
      () => {
        reject(makeAbortError());
      },
      { once: true },
    );
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function getMeResponse(): Response {
  return jsonResponse({
    ok: true,
    result: { id: BOT.id, username: BOT.username, first_name: "Anon" },
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolveFn: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve: (): void => {
      resolveFn?.();
    },
  };
}

function updatesParams(call: CapturedCall | undefined): URLSearchParams {
  if (call === undefined) {
    throw new Error("expected a captured fetch call");
  }
  return new URL(call.url).searchParams;
}

function bodyRecord(call: CapturedCall | undefined): Record<string, unknown> {
  if (call === undefined || typeof call.init?.body !== "string") {
    throw new Error("expected a fetch call with a JSON string body");
  }
  const parsed: unknown = JSON.parse(call.init.body);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected a JSON object body");
  }
  const record: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    record[key] = value;
  }
  return record;
}

function recordingContext(onMessage: (msg: InboundMessage) => void): {
  ctx: ChannelAdapterContext;
  received: InboundMessage[];
} {
  const received: InboundMessage[] = [];
  const ctx: ChannelAdapterContext = {
    bridge: {
      createSession: () => Promise.reject(new Error("unused in telegram tests")),
      send: () => Promise.reject(new Error("unused in telegram tests")),
      subscribe: () => () => undefined,
      getState: () => Promise.reject(new Error("unused in telegram tests")),
      cancel: () => Promise.reject(new Error("unused in telegram tests")),
    },
    handleInbound: (msg: InboundMessage): Promise<void> => {
      received.push(msg);
      onMessage(msg);
      return Promise.resolve();
    },
  };
  return { ctx, received };
}

describe("parseTelegramUpdate", () => {
  const bot = { id: 999, username: "anonbot" };

  test("normalizes a DM text message", () => {
    const parsed = parseTelegramUpdate(
      {
        update_id: 1,
        message: {
          message_id: 10,
          chat: { id: 111, type: "private" },
          from: { id: 42, first_name: "Ada" },
          text: "hello",
        },
      },
      bot,
    );
    expect(parsed).toEqual({
      platform: "telegram",
      chatId: "111",
      senderId: "42",
      senderName: "Ada",
      text: "hello",
      messageId: "10",
      mentionedBot: false,
      isGroup: false,
    });
  });

  test("detects a reply to the bot and carries topic ids", () => {
    const parsed = parseTelegramUpdate(
      {
        update_id: 2,
        message: {
          message_id: 11,
          message_thread_id: 12,
          chat: { id: -100, type: "supergroup" },
          from: { id: 43, first_name: "Bo" },
          text: "answering you",
          reply_to_message: {
            message_id: 55,
            from: { id: 999, first_name: "Anon" },
          },
        },
      },
      bot,
    );
    expect(parsed?.mentionedBot).toBe(true);
    expect(parsed?.isGroup).toBe(true);
    expect(parsed?.replyToId).toBe("55");
    expect(parsed?.topicId).toBe("12");
    expect(parsed?.chatId).toBe("-100");
  });

  test("detects @username mentions; replies to others do not count", () => {
    const mention = parseTelegramUpdate(
      {
        update_id: 3,
        message: {
          message_id: 12,
          chat: { id: -100, type: "group" },
          from: { id: 43 },
          text: "hey @anonbot please",
        },
      },
      bot,
    );
    expect(mention?.mentionedBot).toBe(true);
    expect(mention?.isGroup).toBe(true);

    const otherReply = parseTelegramUpdate(
      {
        update_id: 4,
        message: {
          message_id: 13,
          chat: { id: -100, type: "group" },
          from: { id: 43 },
          text: "replying to someone else",
          reply_to_message: {
            message_id: 56,
            from: { id: 1234 },
          },
        },
      },
      bot,
    );
    expect(otherReply?.mentionedBot).toBe(false);
  });

  test("missing or malformed fields yield undefined", () => {
    const cases: unknown[] = [
      null,
      "nope",
      {},
      { update_id: 1 },
      {
        update_id: 1,
        edited_message: {
          message_id: 1,
          chat: { id: 1, type: "private" },
          from: { id: 2 },
          text: "edited",
        },
      },
      {
        update_id: 1,
        message: {
          message_id: 1,
          chat: { id: 1, type: "private" },
          from: { id: 2 },
          // text missing
        },
      },
      {
        update_id: 1,
        message: {
          message_id: 1,
          chat: { id: 1 },
          from: { id: 2 },
          text: "no chat type",
        },
      },
      {
        update_id: 1,
        message: {
          message_id: 1,
          chat: { id: 1, type: "private" },
          from: { first_name: "NoId" },
          text: "no sender id",
        },
      },
      {
        update_id: 1,
        message: {
          chat: { id: 1, type: "private" },
          from: { id: 2 },
          text: "no message id",
        },
      },
    ];
    for (const raw of cases) {
      expect(parseTelegramUpdate(raw, bot)).toBeUndefined();
    }
  });
});

describe("TelegramAdapter polling", () => {
  test("getMe then a batch: normalized inbound, mention/group flags, offset persisted per update", async () => {
    const { fetchFn, calls } = scriptedFetch([
      () => getMeResponse(),
      () =>
        jsonResponse({
          ok: true,
          result: [
            {
              update_id: 10,
              message: {
                message_id: 1,
                chat: { id: 111, type: "private" },
                from: { id: 42, first_name: "Ada" },
                text: "hello dm",
              },
            },
            {
              update_id: 11,
              message: {
                message_id: 2,
                chat: { id: -100, type: "supergroup" },
                from: { id: 43, first_name: "Bo" },
                text: "hi @anonbot help",
              },
            },
            {
              update_id: 12,
              message: {
                message_id: 3,
                chat: { id: -100, type: "supergroup" },
                from: { id: 43, first_name: "Bo" },
                text: "just chatting",
              },
            },
            {
              update_id: 13,
              edited_message: {
                message_id: 4,
                chat: { id: 111, type: "private" },
                from: { id: 42 },
                text: "edited",
              },
            },
          ],
        }),
      // Third call onward: hang until aborted.
    ]);

    const offsets: number[] = [];
    const sawFinalOffset = deferred();
    const { ctx, received } = recordingContext(() => undefined);
    const adapter = new TelegramAdapter({
      botToken: TOKEN,
      fetchFn,
      apiBaseUrl: API_BASE,
      pollTimeoutSec: 5,
      limit: 2,
      initialOffset: 7,
      onOffset: (offset) => {
        offsets.push(offset);
        if (offset === 14) {
          sawFinalOffset.resolve();
        }
      },
    });

    const started = adapter.start(ctx);
    await sawFinalOffset.promise;

    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toBe(`${API_BASE}/bot${TOKEN}/getMe`);

    const firstParams = updatesParams(calls[1]);
    expect(firstParams.get("timeout")).toBe("5");
    expect(firstParams.get("limit")).toBe("2");
    expect(firstParams.get("offset")).toBe("7");
    expect(firstParams.get("allowed_updates")).toBe(JSON.stringify(["message"]));

    // The edited_message update is skipped for inbound but still
    // advances the offset, so the next poll starts after it.
    const secondParams = updatesParams(calls[2]);
    expect(secondParams.get("offset")).toBe("14");
    expect(offsets).toEqual([11, 12, 13, 14]);

    expect(received).toHaveLength(3);
    expect(received[0]).toMatchObject({
      chatId: "111",
      senderId: "42",
      text: "hello dm",
      mentionedBot: false,
      isGroup: false,
    });
    expect(received[1]).toMatchObject({
      chatId: "-100",
      text: "hi @anonbot help",
      mentionedBot: true,
      isGroup: true,
    });
    expect(received[2]).toMatchObject({
      text: "just chatting",
      mentionedBot: false,
      isGroup: true,
    });

    await adapter.stop();
    await started;
    await adapter.stop();
  });

  test("HTTP error once then success: backoff sleep is recorded and the loop continues", async () => {
    const { fetchFn, calls } = scriptedFetch([
      () => getMeResponse(),
      () =>
        jsonResponse({ ok: false, description: "Internal Server Error" }, 500),
      () =>
        jsonResponse({
          ok: true,
          result: [
            {
              update_id: 30,
              message: {
                message_id: 9,
                chat: { id: 111, type: "private" },
                from: { id: 42, first_name: "Ada" },
                text: "after the error",
              },
            },
          ],
        }),
    ]);

    const sleeps: number[] = [];
    const logs: string[] = [];
    const gotMessage = deferred();
    const { ctx, received } = recordingContext(() => gotMessage.resolve());
    const adapter = new TelegramAdapter({
      botToken: TOKEN,
      fetchFn,
      apiBaseUrl: API_BASE,
      logger: (line) => logs.push(line),
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });

    const started = adapter.start(ctx);
    await gotMessage.promise;

    expect(received).toHaveLength(1);
    expect(received[0]?.text).toBe("after the error");
    expect(sleeps).toEqual([1000]);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    const joinedLogs = logs.join("\n");
    expect(joinedLogs).toContain("polling failed");
    expect(joinedLogs).not.toContain(TOKEN);

    await adapter.stop();
    await started;
  });

  test("constructor rejects an empty bot token", () => {
    expect(() => new TelegramAdapter({ botToken: "  " })).toThrow(TypeError);
    expect(() => new TelegramAdapter({ botToken: "" })).toThrow(TypeError);
  });
});

describe("TelegramAdapter send", () => {
  test("posts sendMessage with chat_id, text, and reply_parameters; sends long text as-is", async () => {
    const { fetchFn, calls } = scriptedFetch([
      () => jsonResponse({ ok: true, result: { message_id: 99 } }),
      () => jsonResponse({ ok: true, result: { message_id: 100 } }),
    ]);
    const adapter = new TelegramAdapter({
      botToken: TOKEN,
      fetchFn,
      apiBaseUrl: API_BASE,
    });

    await adapter.send({ chatId: "111" }, "hello there", { replyToId: "77" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API_BASE}/bot${TOKEN}/sendMessage`);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(bodyRecord(calls[0])).toEqual({
      chat_id: "111",
      text: "hello there",
      reply_parameters: { message_id: 77 },
    });

    const longText = "x".repeat(5000);
    await adapter.send({ chatId: "111" }, longText);
    expect(calls).toHaveLength(2);
    const secondBody = bodyRecord(calls[1]);
    expect(secondBody["text"]).toBe(longText);
    expect(secondBody["reply_parameters"]).toBeUndefined();
  });

  test("a Telegram error surfaces its description without the token", async () => {
    const { fetchFn } = scriptedFetch([
      () => jsonResponse({ ok: false, description: "chat not found" }, 400),
    ]);
    const adapter = new TelegramAdapter({
      botToken: TOKEN,
      fetchFn,
      apiBaseUrl: API_BASE,
    });
    let caught: unknown;
    try {
      await adapter.send({ chatId: "111" }, "hi");
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error("expected send to reject with an Error");
    }
    expect(caught.message).toContain("chat not found");
    expect(caught.message).not.toContain(TOKEN);
  });
});
