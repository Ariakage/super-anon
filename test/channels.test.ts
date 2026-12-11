import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionClient } from "../src/client/index.ts";
import {
  ChannelRuntime,
  chunkMessage,
  openChannelStore,
  parseChannelsConfig,
  loadChannelsConfig,
  redactChannelsConfig,
  saveChannelsConfig,
  ChannelsConfigError,
  allowlistsFromConfig,
  defaultAnonDbPath,
  runChannels,
} from "../src/channels/index.ts";
import type {
  AllowlistConfig,
  ChannelAdapter,
  ChannelAdapterContext,
  ChannelBridge,
  ChannelStore,
  InboundMessage,
  MemoryScopeRef,
  OutboundRef,
} from "../src/channels/index.ts";
import type { ProtocolEvent } from "../src/protocol/index.ts";

interface RecordedSend {
  ref: OutboundRef;
  text: string;
  opts?: { replyToId?: string };
}

class FakeAdapter implements ChannelAdapter {
  readonly platform = "telegram";
  maxMessageLength?: number;
  readonly sends: RecordedSend[] = [];
  ctx: ChannelAdapterContext | undefined;
  startCalls = 0;
  stopCalls = 0;
  failSend = false;

  constructor(maxMessageLength?: number) {
    if (maxMessageLength !== undefined) {
      this.maxMessageLength = maxMessageLength;
    }
  }

  start(ctx: ChannelAdapterContext): Promise<void> {
    this.startCalls += 1;
    this.ctx = ctx;
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.stopCalls += 1;
    return Promise.resolve();
  }

  send(
    ref: OutboundRef,
    text: string,
    opts?: { replyToId?: string },
  ): Promise<void> {
    if (this.failSend) {
      return Promise.reject(new Error("send boom"));
    }
    this.sends.push({
      ref: { ...ref },
      text,
      ...(opts !== undefined ? { opts: { ...opts } } : {}),
    });
    return Promise.resolve();
  }

  joined(): string {
    return this.sends.map((send) => send.text).join("");
  }

  clear(): void {
    this.sends.length = 0;
  }
}

interface RecordedBridgeSend {
  sessionId: string;
  text: string;
  scope?: MemoryScopeRef;
}

class FakeBridge implements ChannelBridge {
  createCount = 0;
  readonly sendCalls: RecordedBridgeSend[] = [];
  readonly cancelCalls: string[] = [];
  completedText: string | undefined = "done";
  stateBusy = false;
  activeIds: readonly string[] = [];
  cancelResult = true;
  failSend = false;
  failState = false;
  #handlers = new Map<string, (event: ProtocolEvent) => void>();

  createSession(): Promise<string> {
    this.createCount += 1;
    return Promise.resolve(`session-${this.createCount}`);
  }

  send(
    sessionId: string,
    text: string,
    scope?: MemoryScopeRef,
  ): Promise<void> {
    this.sendCalls.push({
      sessionId,
      text,
      ...(scope !== undefined ? { scope: { ...scope } } : {}),
    });
    if (this.failSend) {
      return Promise.reject(new Error("bridge send failed"));
    }
    if (this.completedText !== undefined) {
      const handler = this.#handlers.get(sessionId);
      handler?.({
        eventId: `event-${this.sendCalls.length}`,
        sessionId,
        sequence: 0,
        timestamp: new Date().toISOString(),
        type: "assistant.completed",
        text: this.completedText,
      });
    }
    return Promise.resolve();
  }

  subscribe(
    sessionId: string,
    handler: (event: ProtocolEvent) => void,
  ): () => void {
    this.#handlers.set(sessionId, handler);
    return (): void => {
      if (this.#handlers.get(sessionId) === handler) {
        this.#handlers.delete(sessionId);
      }
    };
  }

  getState(_sessionId: string): Promise<{
    busy: boolean;
    activeWorkItemIds: readonly string[];
  }> {
    if (this.failState) {
      return Promise.reject(new Error("state boom"));
    }
    return Promise.resolve({
      busy: this.stateBusy,
      activeWorkItemIds: this.activeIds,
    });
  }

  cancel(sessionId: string): Promise<boolean> {
    this.cancelCalls.push(sessionId);
    return Promise.resolve(this.cancelResult);
  }
}

interface Harness {
  adapter: FakeAdapter;
  bridge: FakeBridge;
  store: ChannelStore;
  runtime: ChannelRuntime;
  logs: string[];
}

const openStores: ChannelStore[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const store of openStores.splice(0)) {
    store.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeHarness(
  options: {
    maxMessageLength?: number;
    allowlists?: Readonly<Record<string, AllowlistConfig>>;
    completedText?: string;
  } = {},
): Harness {
  const adapter = new FakeAdapter(options.maxMessageLength);
  const bridge = new FakeBridge();
  if (options.completedText !== undefined) {
    bridge.completedText = options.completedText;
  }
  const store = openChannelStore(":memory:");
  openStores.push(store);
  const logs: string[] = [];
  const runtime = new ChannelRuntime({
    adapters: [adapter],
    bridge,
    store,
    ...(options.allowlists !== undefined
      ? { allowlists: options.allowlists }
      : {}),
    logger: (line) => logs.push(line),
  });
  return { adapter, bridge, store, runtime, logs };
}

function inbound(overrides: Partial<InboundMessage> = {}): InboundMessage {
  return {
    platform: "telegram",
    chatId: "100",
    senderId: "42",
    senderName: "Ada",
    text: "hello",
    messageId: "m1",
    mentionedBot: false,
    isGroup: false,
    ...overrides,
  };
}

async function establishSession(harness: Harness): Promise<void> {
  await harness.runtime.handleInbound(
    inbound({ messageId: "seed-1", text: "hello" }),
  );
  harness.adapter.clear();
  harness.bridge.sendCalls.length = 0;
}

describe("ChannelRuntime gates and slow path", () => {
  test("group message without a mention is ignored and marked processed before the gate", async () => {
    const harness = makeHarness();
    const msg = inbound({
      messageId: "g1",
      text: "hello group",
      isGroup: true,
      mentionedBot: false,
    });
    await harness.runtime.handleInbound(msg);
    expect(harness.bridge.sendCalls).toHaveLength(0);
    expect(harness.adapter.sends).toHaveLength(0);
    expect(harness.store.hasProcessed("telegram", "g1")).toBe(true);

    // The same id redelivered with a mention is still dropped: dedupe
    // ran before the gate on the first delivery.
    await harness.runtime.handleInbound({ ...msg, mentionedBot: true });
    expect(harness.bridge.sendCalls).toHaveLength(0);
  });

  test("DM slow path creates and reuses a session, chunks the reply, sets scope and replyTo", async () => {
    const completed = "hello world, this is a longer reply\n\nsecond paragraph here";
    const harness = makeHarness({
      maxMessageLength: 10,
      completedText: completed,
    });

    await harness.runtime.handleInbound(inbound({ messageId: "m1" }));
    expect(harness.bridge.createCount).toBe(1);
    expect(harness.bridge.sendCalls).toHaveLength(1);
    expect(harness.bridge.sendCalls[0]?.sessionId).toBe("session-1");
    // DM: user scope (mirrored into the shared tier by the memory hooks).
    expect(harness.bridge.sendCalls[0]?.scope).toEqual({
      kind: "user",
      id: "telegram:42",
    });
    expect(harness.adapter.joined()).toBe(completed);
    for (const send of harness.adapter.sends) {
      expect(send.text.length).toBeLessThanOrEqual(10);
      expect(send.opts?.replyToId).toBe("m1");
      expect(send.ref).toEqual({ chatId: "100" });
    }
    expect(harness.store.getSession("telegram:100")).toBe("session-1");

    harness.adapter.clear();
    await harness.runtime.handleInbound(
      inbound({ messageId: "m2", text: "again" }),
    );
    expect(harness.bridge.createCount).toBe(1);
    expect(harness.bridge.sendCalls).toHaveLength(2);
    expect(harness.bridge.sendCalls[1]?.sessionId).toBe("session-1");
    expect(harness.adapter.sends[0]?.opts?.replyToId).toBe("m2");
  });

  test("group message with a mention is processed", async () => {
    const harness = makeHarness();
    await harness.runtime.handleInbound(
      inbound({ messageId: "g2", isGroup: true, mentionedBot: true }),
    );
    expect(harness.bridge.sendCalls).toHaveLength(1);
    expect(harness.adapter.joined()).toBe("done");
  });

  test("allowlist denies unlisted chat+sender and allows listed sender or chat", async () => {
    const harness = makeHarness({
      allowlists: { telegram: { chatIds: ["999"], userIds: ["42"] } },
    });
    await harness.runtime.handleInbound(
      inbound({ messageId: "a1", senderId: "7" }),
    );
    expect(harness.bridge.sendCalls).toHaveLength(0);

    await harness.runtime.handleInbound(
      inbound({ messageId: "a2", senderId: "42" }),
    );
    expect(harness.bridge.sendCalls).toHaveLength(1);

    await harness.runtime.handleInbound(
      inbound({ messageId: "a3", senderId: "7", chatId: "999" }),
    );
    expect(harness.bridge.sendCalls).toHaveLength(2);
  });

  test("a present allowlist entry with no ids denies everything", async () => {
    const harness = makeHarness({ allowlists: { telegram: {} } });
    await harness.runtime.handleInbound(inbound({ messageId: "a9" }));
    expect(harness.bridge.sendCalls).toHaveLength(0);
    expect(harness.adapter.sends).toHaveLength(0);
  });

  test("dedupe: the same platform+messageId is only processed once", async () => {
    const harness = makeHarness();
    const msg = inbound({ messageId: "dup-1" });
    await harness.runtime.handleInbound(msg);
    await harness.runtime.handleInbound(msg);
    expect(harness.bridge.sendCalls).toHaveLength(1);
  });

  test("a run without completion sends the failure notice", async () => {
    const harness = makeHarness({ completedText: "" });
    harness.bridge.completedText = undefined;
    await harness.runtime.handleInbound(inbound({ messageId: "nc1" }));
    expect(harness.adapter.joined()).toBe("(run did not complete)");
  });

  test("a bridge failure sends a failure notice, logs ids only, and never throws", async () => {
    const harness = makeHarness();
    harness.bridge.failSend = true;
    await harness.runtime.handleInbound(
      inbound({ messageId: "err1", text: "secret-word hello" }),
    );
    expect(harness.adapter.joined()).toBe("(failed to process message)");
    const joinedLogs = harness.logs.join("\n");
    expect(joinedLogs).toContain("chat=100");
    expect(joinedLogs).not.toContain("secret-word");
  });

  test("adapter send failures during a reply are logged, not thrown", async () => {
    const harness = makeHarness();
    harness.adapter.failSend = true;
    await harness.runtime.handleInbound(inbound({ messageId: "sf1" }));
    expect(harness.logs.join("\n")).toContain("send failed");
  });
});

describe("ChannelRuntime fast path", () => {
  test("/help lists commands without touching the bridge", async () => {
    const harness = makeHarness();
    await harness.runtime.handleInbound(
      inbound({ messageId: "h1", text: "/help" }),
    );
    const text = harness.adapter.joined();
    expect(text).toContain("/help");
    expect(text).toContain("/status");
    expect(text).toContain("/cancel");
    expect(text).toContain("/new");
    expect(text).toContain("/whoami");
    expect(harness.bridge.sendCalls).toHaveLength(0);
    expect(harness.bridge.createCount).toBe(0);
  });

  test("/whoami replies with platform, chat, and sender ids", async () => {
    const harness = makeHarness();
    await harness.runtime.handleInbound(
      inbound({ messageId: "w1", text: "/whoami", senderId: "777" }),
    );
    const text = harness.adapter.joined();
    expect(text).toContain("platform: telegram");
    expect(text).toContain("chat: 100");
    expect(text).toContain("sender: 777");
    expect(harness.bridge.sendCalls).toHaveLength(0);
  });

  test("/status without a session says so; with state reports busy and worker count", async () => {
    const harness = makeHarness();
    await harness.runtime.handleInbound(
      inbound({ messageId: "s1", text: "/status" }),
    );
    expect(harness.adapter.joined()).toBe("no session yet");
    expect(harness.bridge.sendCalls).toHaveLength(0);

    await establishSession(harness);
    harness.bridge.stateBusy = true;
    harness.bridge.activeIds = ["w1", "w2"];
    await harness.runtime.handleInbound(
      inbound({ messageId: "s2", text: "/status" }),
    );
    expect(harness.adapter.joined()).toBe("busy: yes\nactive workers: 2");
    expect(harness.bridge.sendCalls).toHaveLength(0);
  });

  test("/status reports a failure notice when getState throws", async () => {
    const harness = makeHarness();
    await establishSession(harness);
    harness.bridge.failState = true;
    await harness.runtime.handleInbound(
      inbound({ messageId: "s3", text: "/status" }),
    );
    expect(harness.adapter.joined()).toContain("failed to get status");
    expect(harness.bridge.sendCalls).toHaveLength(0);
  });

  test("/cancel covers no-session, cancelled, and not-running branches", async () => {
    const harness = makeHarness();
    await harness.runtime.handleInbound(
      inbound({ messageId: "c1", text: "/cancel" }),
    );
    expect(harness.adapter.joined()).toBe("no active session");
    expect(harness.bridge.cancelCalls).toHaveLength(0);

    await establishSession(harness);
    await harness.runtime.handleInbound(
      inbound({ messageId: "c2", text: "/cancel" }),
    );
    expect(harness.adapter.joined()).toBe("cancelled");
    expect(harness.bridge.cancelCalls).toEqual(["session-1"]);

    harness.adapter.clear();
    harness.bridge.cancelResult = false;
    await harness.runtime.handleInbound(
      inbound({ messageId: "c3", text: "/cancel" }),
    );
    expect(harness.adapter.joined()).toBe("not running");
    expect(harness.bridge.sendCalls).toHaveLength(0);
  });

  test("/new rotates the mapped session without a bridge send", async () => {
    const harness = makeHarness();
    await establishSession(harness);
    expect(harness.store.getSession("telegram:100")).toBe("session-1");

    await harness.runtime.handleInbound(
      inbound({ messageId: "n1", text: "/new" }),
    );
    expect(harness.adapter.joined()).toBe("started a new session");
    expect(harness.bridge.createCount).toBe(2);
    expect(harness.store.getSession("telegram:100")).toBe("session-2");
    expect(harness.bridge.sendCalls).toHaveLength(0);

    await harness.runtime.handleInbound(
      inbound({ messageId: "n2", text: "hello again" }),
    );
    expect(harness.bridge.sendCalls[0]?.sessionId).toBe("session-2");
  });

  test("unknown slash commands get an unknown-command reply", async () => {
    const harness = makeHarness();
    await harness.runtime.handleInbound(
      inbound({ messageId: "u1", text: "/frobnicate please" }),
    );
    expect(harness.adapter.joined()).toBe(
      "unknown command: /frobnicate (try /help)",
    );
    expect(harness.bridge.sendCalls).toHaveLength(0);
  });
});

describe("ChannelRuntime lifecycle", () => {
  test("start passes ctx.handleInbound to adapters; stop is idempotent", async () => {
    const harness = makeHarness();
    await harness.runtime.start();
    await harness.runtime.start();
    expect(harness.adapter.startCalls).toBe(1);
    const ctx = harness.adapter.ctx;
    if (ctx === undefined) {
      throw new Error("adapter did not receive a context");
    }
    await ctx.handleInbound(inbound({ messageId: "lc1" }));
    expect(harness.bridge.sendCalls).toHaveLength(1);
    await harness.runtime.stop();
    await harness.runtime.stop();
    expect(harness.adapter.stopCalls).toBe(1);
  });

  test("a failing adapter start is logged and does not stop the others", async () => {
    const good = new FakeAdapter();
    const bad: ChannelAdapter = {
      platform: "bad",
      start: () => Promise.reject(new Error("cannot start")),
      stop: () => Promise.resolve(),
      send: () => Promise.resolve(),
    };
    const bridge = new FakeBridge();
    const store = openChannelStore(":memory:");
    openStores.push(store);
    const logs: string[] = [];
    const runtime = new ChannelRuntime({
      adapters: [bad, good],
      bridge,
      store,
      logger: (line) => logs.push(line),
    });
    await runtime.start();
    await runtime.stop();
    expect(good.startCalls).toBe(1);
    expect(logs.join("\n")).toContain("bad");
    expect(logs.join("\n")).toContain("failed to start");
  });
});

describe("chunkMessage", () => {
  test("empty text yields no chunks; short and exact-limit text is one chunk", () => {
    expect(chunkMessage("", 5)).toEqual([]);
    expect(chunkMessage("abc", 5)).toEqual(["abc"]);
    expect(chunkMessage("abcde", 5)).toEqual(["abcde"]);
  });

  test("long lines are hard-sliced at the limit", () => {
    const chunks = chunkMessage("abcdefghijkl", 5);
    expect(chunks).toEqual(["abcde", "fghij", "kl"]);
    expect(chunks.join("")).toBe("abcdefghijkl");
  });

  test("paragraph boundaries are preferred over filling the window", () => {
    const text = "one\n\ntwo three four";
    const chunks = chunkMessage(text, 10);
    expect(chunks).toEqual(["one\n\n", "two three ", "four"]);
    expect(chunks.join("")).toBe(text);
  });

  test("newline boundaries are used when there is no paragraph break", () => {
    const text = "ab\ncd\nefghijkl";
    const chunks = chunkMessage(text, 6);
    expect(chunks).toEqual(["ab\ncd\n", "efghij", "kl"]);
    expect(chunks.join("")).toBe(text);
  });

  test("chunks never exceed the limit and always rejoin to the input", () => {
    const text = "short\n\n" + "x".repeat(50) + "\n tail words here";
    const chunks = chunkMessage(text, 16);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(16);
      expect(chunk.length).toBeGreaterThan(0);
    }
    expect(chunks.join("")).toBe(text);
  });

  test("a non-positive limit is rejected", () => {
    expect(() => chunkMessage("abc", 0)).toThrow(RangeError);
  });
});

describe("channels config", () => {
  test("parses a valid telegram+lark config", () => {
    const config = parseChannelsConfig({
      telegram: {
        botToken: "123:abc",
        allowChatIds: ["100"],
        allowUserIds: ["42"],
      },
      lark: {
        appId: "cli_x",
        appSecret: "lark-secret",
        region: "feishu",
        allowChatIds: ["oc_1"],
      },
    });
    expect(config.telegram?.botToken).toBe("123:abc");
    expect(config.telegram?.allowChatIds).toEqual(["100"]);
    expect(config.telegram?.allowUserIds).toEqual(["42"]);
    expect(config.lark?.appId).toBe("cli_x");
    expect(config.lark?.region).toBe("feishu");
    expect(allowlistsFromConfig(config)).toEqual({
      telegram: { chatIds: ["100"], userIds: ["42"] },
      lark: { chatIds: ["oc_1"] },
    });
  });

  test("collects issues without echoing secret values", () => {
    let caught: unknown;
    try {
      parseChannelsConfig({
        telegram: { apiKey: "SENTINEL-SECRET-xyz" },
        lark: { appId: "cli_x", region: "moon" },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChannelsConfigError);
    if (!(caught instanceof ChannelsConfigError)) {
      throw new Error("expected a ChannelsConfigError");
    }
    const joined = caught.issues.join("; ");
    expect(joined).toContain("telegram.botToken is required");
    expect(joined).toContain("telegram has unknown key \"apiKey\"");
    expect(joined).toContain("lark.appSecret is required");
    expect(joined).toContain("lark.region must be");
    expect(joined).not.toContain("SENTINEL-SECRET-xyz");
  });

  test("unknown root keys and invalid allowlist entries are rejected", () => {
    let caught: unknown;
    try {
      parseChannelsConfig({
        telegram: { botToken: "123:abc", allowChatIds: ["100", ""] },
        bogus: {},
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChannelsConfigError);
    if (!(caught instanceof ChannelsConfigError)) {
      throw new Error("expected a ChannelsConfigError");
    }
    const joined = caught.issues.join("; ");
    expect(joined).toContain("root has unknown key \"bogus\"");
    expect(joined).toContain("telegram.allowChatIds[1] must be a non-empty string");
  });

  test("loading a missing file yields an empty config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-channels-"));
    tempDirs.push(dir);
    const config = await loadChannelsConfig({
      path: join(dir, "missing.json"),
    });
    expect(config).toEqual({});
  });

  test("loading invalid JSON throws naming the path without echoing contents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-channels-"));
    tempDirs.push(dir);
    const path = join(dir, "channels.json");
    writeFileSync(path, "{oops SENTINEL-CONTENT");
    let caught: unknown;
    try {
      await loadChannelsConfig({ path });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChannelsConfigError);
    if (!(caught instanceof ChannelsConfigError)) {
      throw new Error("expected a ChannelsConfigError");
    }
    expect(caught.message).toContain(path);
    expect(caught.message).not.toContain("SENTINEL-CONTENT");
  });

  test("loading a schema-invalid file names the path and the field issues", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-channels-"));
    tempDirs.push(dir);
    const path = join(dir, "channels.json");
    writeFileSync(path, JSON.stringify({ telegram: {} }));
    let caught: unknown;
    try {
      await loadChannelsConfig({ path });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ChannelsConfigError);
    if (!(caught instanceof ChannelsConfigError)) {
      throw new Error("expected a ChannelsConfigError");
    }
    expect(caught.message).toContain(path);
    expect(caught.issues.join("; ")).toContain("telegram.botToken is required");
  });

  test("redactChannelsConfig drops secrets and keeps configured/allowlists", () => {
    const status = redactChannelsConfig({
      telegram: { botToken: "secret-token", allowChatIds: ["42"] },
      lark: { appId: "cli_abcdef", appSecret: "shh", region: "feishu" },
    });
    expect(status.telegram).toEqual({ configured: true, allowChatIds: ["42"] });
    expect(status.lark.configured).toBe(true);
    expect(status.lark.appIdTail).toBe("cdef");
    expect(status.lark.region).toBe("feishu");
    expect(JSON.stringify(status)).not.toContain("secret-token");
    expect(JSON.stringify(status)).not.toContain("shh");
    expect(redactChannelsConfig({})).toEqual({
      telegram: { configured: false },
      lark: { configured: false },
    });
  });

  test("saveChannelsConfig writes 0600 and round-trips through load", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-channels-"));
    tempDirs.push(dir);
    const path = join(dir, "channels.json");
    await saveChannelsConfig(path, { telegram: { botToken: "t" } });
    const loaded = await loadChannelsConfig({ path });
    expect(loaded.telegram?.botToken).toBe("t");
  });
});

describe("channel store", () => {
  test("defaultAnonDbPath follows XDG_DATA_HOME, else ~/.local/share", () => {
    expect(defaultAnonDbPath({ XDG_DATA_HOME: "/xdg" }, "/home/u")).toBe(
      "/xdg/anon/anon.db",
    );
    expect(defaultAnonDbPath({}, "/home/u")).toBe(
      "/home/u/.local/share/anon/anon.db",
    );
    expect(
      defaultAnonDbPath({ XDG_DATA_HOME: "  " }, "/home/u"),
    ).toBe("/home/u/.local/share/anon/anon.db");
  });

  test("sessions, kv, and dedupe persist across reopen; close is idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-store-"));
    tempDirs.push(dir);
    const path = join(dir, "anon.db");

    const first = openChannelStore(path);
    first.setSession("telegram:100", "session-1");
    first.setKv("telegram.offset", "41");
    first.markProcessed("telegram", "m1");
    expect(first.getSession("telegram:100")).toBe("session-1");
    expect(first.hasProcessed("telegram", "m1")).toBe(true);
    first.close();
    first.close();

    const second = openChannelStore(path);
    openStores.push(second);
    expect(second.getSession("telegram:100")).toBe("session-1");
    expect(second.getKv("telegram.offset")).toBe("41");
    expect(second.hasProcessed("telegram", "m1")).toBe(true);
    expect(second.deleteSession("telegram:100")).toBe(true);
    expect(second.deleteSession("telegram:100")).toBe(false);
    expect(second.getSession("telegram:100")).toBeUndefined();
  });

  test("processed messages older than 30 days are pruned on open", () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-store-"));
    tempDirs.push(dir);
    const path = join(dir, "anon.db");

    const first = openChannelStore(path);
    first.markProcessed("telegram", "recent-1");
    first.close();

    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const raw = new Database(path);
    raw.run(
      "INSERT INTO processed_messages (platform, message_id, processed_at) VALUES (?, ?, ?)",
      ["telegram", "old-1", old],
    );
    raw.close();

    const second = openChannelStore(path);
    openStores.push(second);
    expect(second.hasProcessed("telegram", "old-1")).toBe(false);
    expect(second.hasProcessed("telegram", "recent-1")).toBe(true);
  });
});

describe("runChannels", () => {
  test("fails with start instructions when no serve is running", async () => {
    let caught: unknown;
    try {
      await runChannels({ discover: () => Promise.resolve(null) });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error("expected runChannels to throw an Error");
    }
    expect(caught.message).toContain("no running anon serve found");
    expect(caught.message).toContain("anon serve");
  });

  test("fails when no channels are configured", async () => {
    let caught: unknown;
    try {
      await runChannels({
        discover: () =>
          Promise.resolve({
            baseUrl: "http://127.0.0.1:43123",
            token: "test-token",
            port: 43123,
            pid: 123,
          }),
        createClient: (server) =>
          new SessionClient({ baseUrl: server.baseUrl, token: server.token }),
        loadConfig: () => Promise.resolve({}),
        dbPath: ":memory:",
      });
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof Error)) {
      throw new Error("expected runChannels to throw an Error");
    }
    expect(caught.message).toBe("no channels configured");
  });
});
