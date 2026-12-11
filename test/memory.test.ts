import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryHooks,
  createMemorySearchTool,
  createMemoryRememberTool,
  defaultMemoryDbPath,
  openMemoryStore,
} from "../src/runtime/memory/index.ts";
import type {
  MemoryScope,
  MemoryStore,
  RecordResult,
} from "../src/runtime/memory/index.ts";
import { createFakeModelClient } from "../src/runtime/model-access/index.ts";
import type {
  ModelClient,
  ModelEndpoint,
  ModelEvent,
} from "../src/runtime/model-access/index.ts";
import {
  RouterLoop,
  SessionService,
} from "../src/runtime/router/index.ts";
import type {
  MemoryHookContext,
  MemoryHookEntry,
  MemoryHooks,
  RouterRunInput,
  SessionRunner,
} from "../src/runtime/router/index.ts";
import { ToolRegistry } from "../src/runtime/tools/index.ts";

const LOCAL: MemoryScope = { kind: "local", id: "local" };
const CHAT_A: MemoryScope = { kind: "chat", id: "telegram:111" };
const CHAT_B: MemoryScope = { kind: "chat", id: "telegram:222" };

function makeClock(startIso = "2026-12-11T12:00:00.000Z") {
  let currentMs = new Date(startIso).getTime();
  return {
    now: (): Date => new Date(currentMs),
    set(iso: string): void {
      currentMs = new Date(iso).getTime();
    },
    advance(ms = 1000): void {
      currentMs += ms;
    },
  };
}

function recordOk(
  store: MemoryStore,
  content: string,
  extra?: { scope?: MemoryScope; sessionId?: string; role?: "user" | "assistant" },
): string {
  const result: RecordResult = store.record({
    sessionId: extra?.sessionId ?? "test-session",
    role: extra?.role ?? "user",
    content,
    ...(extra?.scope !== undefined ? { scope: extra.scope } : {}),
  });
  if (!result.recorded) {
    throw new Error(`expected record to succeed, got refusal: ${result.reason}`);
  }
  return result.id;
}

describe("memory store record and recall", () => {
  test("record and recall round-trip with formatted lines and list fields", () => {
    const clock = makeClock();
    const store = openMemoryStore(":memory:", { now: clock.now });

    const id = recordOk(store, "the bakery on_uinting street opens early", {
      sessionId: "sess-1",
    });

    const recalled = store.recall("bakery early");
    expect(recalled).toEqual([
      "[local:local 2026-12-11] the bakery on_uinting street opens early",
    ]);

    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id,
      scopeKind: "local",
      scopeId: "local",
      sessionId: "sess-1",
      role: "user",
      content: "the bakery on_uinting street opens early",
      createdAt: "2026-12-11T12:00:00.000Z",
      updatedAt: "2026-12-11T12:00:00.000Z",
      accessCount: 1,
    });
    expect(listed[0]?.lastAccessedAt).toBe("2026-12-11T12:00:00.000Z");
    store.close();
  });

  test("bm25 relevance ranks a multi-term match first, recency breaks ties", () => {
    const clock = makeClock();
    const store = openMemoryStore(":memory:", { now: clock.now });

    // Strong match recorded first (older); weaker match is newer. The
    // three-term match must still outrank the one-term match.
    recordOk(store, "alpha beta gamma project notes");
    clock.advance();
    recordOk(store, "alpha project notes filler words here today");

    const ranked = store.recall("alpha beta gamma");
    expect(ranked).toHaveLength(2);
    expect(ranked[0]).toContain("alpha beta gamma project notes");
    expect(ranked[1]).toContain("alpha project notes filler");

    // Tie on bm25 (same term, same shape): newest first.
    const tieStore = openMemoryStore(":memory:", { now: clock.now });
    recordOk(tieStore, "sharedterm first note");
    clock.advance();
    recordOk(tieStore, "sharedterm second note");
    const tied = tieStore.recall("sharedterm");
    expect(tied).toHaveLength(2);
    expect(tied[0]).toContain("second");
    expect(tied[1]).toContain("first");

    store.close();
    tieStore.close();
  });

  test("scope isolation, local fallback order, and no-scope local-only recall", () => {
    const clock = makeClock();
    const store = openMemoryStore(":memory:", { now: clock.now });

    recordOk(store, "falcon chatnote for group alpha", { scope: CHAT_A });
    clock.advance();
    // Local entry is newer, but chat scope is searched first.
    recordOk(store, "falcon localnote for everyone");

    const fromChatA = store.recall("falcon", CHAT_A);
    expect(fromChatA).toHaveLength(2);
    expect(fromChatA[0]).toContain("[chat:telegram:111");
    expect(fromChatA[0]).toContain("chatnote");
    expect(fromChatA[1]).toContain("[local:local");
    expect(fromChatA[1]).toContain("localnote");

    // Chat B must not see chat A's content (local fallback has none of it).
    expect(store.recall("chatnote", CHAT_B)).toEqual([]);
    expect(store.recall("chatnote", CHAT_A)).toHaveLength(1);

    // No scope: local only.
    expect(store.recall("chatnote")).toEqual([]);
    expect(store.recall("localnote")).toHaveLength(1);

    // Explicit local scope behaves like the fallback alone.
    expect(store.recall("falcon", LOCAL)).toHaveLength(1);

    store.close();
  });

  test("multi-term OR matching, short-term filtering, and the 8-term cap", () => {
    const store = openMemoryStore(":memory:", { now: makeClock().now });
    recordOk(store, "banana smoothie recipe");
    recordOk(store, "orchid care instructions");

    // OR semantics: each side alone is enough to match.
    expect(store.recall("apple banana")).toHaveLength(1);
    expect(store.recall("orchid tulip")).toHaveLength(1);

    // Terms shorter than 3 characters are ignored entirely.
    expect(store.recall("go")).toEqual([]);
    expect(store.recall("is it ok")).toEqual([]);

    // Only the first 8 terms are used: the 9th term cannot match.
    recordOk(store, "iiitarget uniqueword");
    expect(
      store.recall("aaa bbb ccc ddd eee fff ggg hhh iiitarget"),
    ).toEqual([]);
    expect(store.recall("iiitarget aaa bbb")).toHaveLength(1);

    store.close();
  });

  test("hostile queries do not throw, widen results, or damage the store", () => {
    const store = openMemoryStore(":memory:", { now: makeClock().now });
    recordOk(store, "ordinary notebook entry about gardening");

    const hostile = [
      `" OR "1"="1`,
      "NEAR(",
      `'); DROP TABLE memories; --`,
      `alpha" OR "beta`,
      "***",
      "___",
      "café münchen 東京 日本語テスト単語",
      " ; -- drop table memories",
    ];
    for (const query of hostile) {
      let result: string[] = [];
      expect(() => {
        result = store.recall(query);
      }).not.toThrow();
      // The gardening fixture contains none of the hostile terms, and
      // operators/quotes must never widen the search to return it.
      expect(result).toEqual([]);
    }

    // The table survived and normal recall still works.
    expect(store.list()).toHaveLength(1);
    expect(store.recall("gardening")).toHaveLength(1);
    store.close();
  });

  test("recall caps at 5 entries", () => {
    const clock = makeClock();
    const store = openMemoryStore(":memory:", { now: clock.now });
    for (let index = 0; index < 7; index += 1) {
      recordOk(store, `commonterm entry number${index} uniquetail${index}`);
      clock.advance();
    }
    const recalled = store.recall("commonterm");
    expect(recalled).toHaveLength(5);
    expect(recalled[0]).toContain("uniquetail6");
    expect(recalled[4]).toContain("uniquetail2");
    store.close();
  });

  test("recall caps total content at ~1500 chars with a truncation marker", () => {
    const clock = makeClock();
    const store = openMemoryStore(":memory:", { now: clock.now });
    const idA = recordOk(store, `capterm ${"a".repeat(1000)}`);
    clock.advance();
    const idB = recordOk(store, `capterm ${"b".repeat(1000)}`);
    clock.advance();
    const idC = recordOk(store, `capterm ${"c".repeat(1000)}`);

    const recalled = store.recall("capterm");
    expect(recalled).toHaveLength(2);
    const contents = recalled.map((line) => {
      const marker = line.indexOf("] ");
      if (marker === -1) {
        throw new Error("recall line missing prefix");
      }
      return line.slice(marker + 2);
    });
    const total = contents.reduce((sum, content) => sum + content.length, 0);
    expect(total).toBeLessThanOrEqual(1500);
    expect(contents[0]).toContain("c");
    expect(contents[1]?.endsWith("…[truncated]")).toBe(true);

    // Dropped entries are not counted as accessed.
    const byId = new Map(store.list().map((row) => [row.id, row]));
    expect(byId.get(idC)?.accessCount).toBe(1);
    expect(byId.get(idB)?.accessCount).toBe(1);
    expect(byId.get(idA)?.accessCount).toBe(0);
    store.close();
  });
});

describe("memory record policy", () => {
  test("empty and whitespace-only content is refused as empty", () => {
    const store = openMemoryStore(":memory:");
    for (const content of ["", "   ", "\n\t "]) {
      expect(store.record({ sessionId: "s", role: "user", content })).toEqual({
        recorded: false,
        reason: "empty",
      });
    }
    expect(store.list()).toEqual([]);
    store.close();
  });

  test("secret-shaped content is refused for every pattern family", () => {
    const cases: readonly string[] = [
      "-----BEGIN PRIVATE KEY-----\nMIIBVwIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA1234567890\n-----END PRIVATE KEY-----",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----",
      "Authorization: Bearer abcdefgh12345678",
      "the deploy uses Bearer token-1234567890 here",
      "the deployment key is sk-1234567890abcdef ready",
      "google key AIzaSyD1234567890abcdefghij",
      "token ghp_1234567890abcdefghij",
      "token gho_1234567890abcdefghij",
      "slack token xoxb-1234567890abcd",
      "api_key = zxcvbnm123456",
      "API-KEY: zxcvbnm123456",
      "access token = zxcvbnm123456",
      "access_token=zxcvbnm123456",
      "secret = zxcvbnm123456",
      "password: zxcvbnm123456",
      "passwd=zxcvbnm123456",
    ];
    for (const content of cases) {
      const store = openMemoryStore(":memory:");
      expect(
        store.record({ sessionId: "s", role: "user", content }),
      ).toEqual({ recorded: false, reason: "secret-shaped" });
      expect(store.list()).toEqual([]);
      store.close();
    }
  });

  test("ordinary content mentioning a secret keyword still records", () => {
    const store = openMemoryStore(":memory:");
    expect(
      store.record({
        sessionId: "s",
        role: "user",
        content: "the secret recipe needs fresh basil and thyme",
      }).recorded,
    ).toBe(true);
    expect(
      store.record({
        sessionId: "s",
        role: "user",
        content: "passwords should be rotated often",
      }).recorded,
    ).toBe(true);
    expect(
      store.record({
        sessionId: "s",
        role: "assistant",
        content: "the equation x = 5 is simple",
      }).recorded,
    ).toBe(true);
    expect(store.list()).toHaveLength(3);
    expect(store.recall("secret")).toHaveLength(1);
    store.close();
  });

  test("content longer than 4000 chars is truncated with the marker", () => {
    const store = openMemoryStore(":memory:");
    const long = `alpha ${"x".repeat(5000)}`;
    const id = recordOk(store, long);
    const exact = "y".repeat(4000);
    const exactId = recordOk(store, exact);

    const byId = new Map(store.list().map((row) => [row.id, row]));
    const storedLong = byId.get(id);
    expect(storedLong?.content).toHaveLength(4000 + "…[truncated]".length);
    expect(storedLong?.content.startsWith("alpha xxxx")).toBe(true);
    expect(storedLong?.content.endsWith("…[truncated]")).toBe(true);
    expect(storedLong?.content.slice(0, 4000)).toBe(long.slice(0, 4000));

    const storedExact = byId.get(exactId);
    expect(storedExact?.content).toHaveLength(4000);
    expect(storedExact?.content.endsWith("…[truncated]")).toBe(false);
    store.close();
  });

  test("invalid scope, role, or content types are TypeErrors", () => {
    const store = openMemoryStore(":memory:");
    expect(() =>
      store.record({
        scope: { kind: "chat", id: "" },
        sessionId: "s",
        role: "user",
        content: "hello world",
      }),
    ).toThrow(TypeError);
    expect(() =>
      store.record({
        scope: { kind: "bogus" as unknown as MemoryScope["kind"], id: "x" },
        sessionId: "s",
        role: "user",
        content: "hello world",
      }),
    ).toThrow(TypeError);
    expect(() =>
      store.record({
        sessionId: "s",
        role: "system" as never,
        content: "hello world",
      }),
    ).toThrow(TypeError);
    expect(() =>
      store.record({
        sessionId: "s",
        role: "user",
        content: 42 as never,
      }),
    ).toThrow(TypeError);
    expect(() =>
      store.recall("hello", { kind: "chat", id: "  " }),
    ).toThrow(TypeError);
    expect(store.list()).toEqual([]);
    store.close();
  });

  test("close is idempotent and later operations throw", () => {
    const store = openMemoryStore(":memory:");
    recordOk(store, "soon to close");
    store.close();
    expect(() => store.close()).not.toThrow();
    expect(() =>
      store.record({ sessionId: "s", role: "user", content: "hello there" }),
    ).toThrow("memory store is closed");
    expect(() => store.recall("soon")).toThrow("memory store is closed");
  });
});

describe("memory access stats, list, and delete", () => {
  test("recall increments access_count and stamps last_accessed_at", () => {
    const clock = makeClock("2026-12-11T12:00:00.000Z");
    const store = openMemoryStore(":memory:", { now: clock.now });
    recordOk(store, "access stats note");

    const before = store.list()[0];
    expect(before?.accessCount).toBe(0);
    expect(before !== undefined && "lastAccessedAt" in before).toBe(false);

    clock.set("2026-12-11T13:00:00.000Z");
    expect(store.recall("access")).toHaveLength(1);
    const afterFirst = store.list()[0];
    expect(afterFirst?.accessCount).toBe(1);
    expect(afterFirst?.lastAccessedAt).toBe("2026-12-11T13:00:00.000Z");

    // A non-matching recall does not touch the counters.
    expect(store.recall("nomatchterm")).toEqual([]);
    expect(store.list()[0]?.accessCount).toBe(1);

    clock.set("2026-12-11T14:00:00.000Z");
    expect(store.recall("access")).toHaveLength(1);
    const afterSecond = store.list()[0];
    expect(afterSecond?.accessCount).toBe(2);
    expect(afterSecond?.lastAccessedAt).toBe("2026-12-11T14:00:00.000Z");
    store.close();
  });

  test("list is newest-first, scope-filtered, and limit-aware", () => {
    const clock = makeClock();
    const store = openMemoryStore(":memory:", { now: clock.now });
    recordOk(store, "listterm localone");
    clock.advance();
    recordOk(store, "listterm chatone", { scope: CHAT_A });
    clock.advance();
    recordOk(store, "listterm localtwo");

    expect(store.list().map((row) => row.content)).toEqual([
      "listterm localtwo",
      "listterm chatone",
      "listterm localone",
    ]);
    expect(store.list(LOCAL).map((row) => row.content)).toEqual([
      "listterm localtwo",
      "listterm localone",
    ]);
    expect(store.list(CHAT_A).map((row) => row.content)).toEqual([
      "listterm chatone",
    ]);
    expect(store.list(undefined, 2)).toHaveLength(2);
    expect(store.list(undefined, 0)).toEqual([]);
    expect(() => store.list(undefined, -1)).toThrow(TypeError);
    store.close();
  });

  test("delete removes the row from list and recall; unknown ids return false", () => {
    const store = openMemoryStore(":memory:");
    const keepId = recordOk(store, "keeperterm stays here");
    const dropId = recordOk(store, "dropperterm goes away");

    expect(store.delete(dropId)).toBe(true);
    expect(store.list().map((row) => row.id)).toEqual([keepId]);
    expect(store.recall("dropperterm")).toEqual([]);
    expect(store.recall("keeperterm")).toHaveLength(1);

    expect(store.delete(dropId)).toBe(false);
    expect(store.delete("no-such-id")).toBe(false);
    expect(store.delete("")).toBe(false);
    store.close();
  });
});

describe("memory persistence and schema versioning", () => {
  test("file db persists across reopen, creates parents, and is version 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-memory-test-"));
    const path = join(dir, "nested", "deeper", "anon.db");
    try {
      const clock = makeClock();
      const first = openMemoryStore(path, { now: clock.now });
      recordOk(first, "persistent notebook fact");
      first.close();

      const probe = new Database(path, { readonly: true });
      const versionRow = probe
        .query<{ user_version: number }, []>("PRAGMA user_version")
        .get();
      expect(versionRow?.user_version).toBe(1);
      probe.close();

      const reopened = openMemoryStore(path, { now: clock.now });
      expect(reopened.list().map((row) => row.content)).toEqual([
        "persistent notebook fact",
      ]);
      expect(reopened.recall("persistent")).toHaveLength(1);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a db newer than the supported schema version is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-memory-schema-"));
    const path = join(dir, "anon.db");
    try {
      const seed = new Database(path);
      seed.run("PRAGMA user_version = 99");
      seed.close();

      expect(() => openMemoryStore(path)).toThrow(
        "memory db schema version 99 is newer than supported 1",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("defaultMemoryDbPath honours XDG_DATA_HOME and falls back to ~/.local/share", () => {
    expect(
      defaultMemoryDbPath({ XDG_DATA_HOME: "/tmp/xdg-data" }, "/home/tester"),
    ).toBe("/tmp/xdg-data/anon/anon.db");
    expect(defaultMemoryDbPath({}, "/home/tester")).toBe(
      "/home/tester/.local/share/anon/anon.db",
    );
    expect(
      defaultMemoryDbPath({ XDG_DATA_HOME: "" }, "/home/tester"),
    ).toBe("/home/tester/.local/share/anon/anon.db");
    expect(
      defaultMemoryDbPath({ XDG_DATA_HOME: "   " }, "/home/tester"),
    ).toBe("/home/tester/.local/share/anon/anon.db");
    expect(defaultMemoryDbPath()).toEndWith("anon/anon.db");
  });
});

describe("memory hooks and Router scope threading", () => {
  test("createMemoryHooks delegates record and recall with the scope", async () => {
    const clock = makeClock();
    const store = openMemoryStore(":memory:", { now: clock.now });
    const hooks = createMemoryHooks(store);

    await hooks.record?.({
      sessionId: "sess-hooks",
      role: "user",
      content: "hookscopeterm recorded via hooks",
      scope: CHAT_A,
    });
    await hooks.record?.({
      sessionId: "sess-hooks",
      role: "assistant",
      content: "localhookterm recorded locally",
    });

    const scoped = await hooks.recall?.("hookscopeterm", {
      sessionId: "sess-hooks",
      turn: 0,
      scope: CHAT_A,
    });
    expect(scoped).toEqual([
      "[chat:telegram:111 2026-12-11] hookscopeterm recorded via hooks",
    ]);
    expect(
      await hooks.recall?.("hookscopeterm", {
        sessionId: "sess-hooks",
        turn: 0,
        scope: CHAT_B,
      }),
    ).toEqual([]);
    expect(
      await hooks.recall?.("localhookterm", {
        sessionId: "sess-hooks",
        turn: 0,
      }),
    ).toHaveLength(1);

    // A secret-shaped record through the hooks is swallowed silently.
    await hooks.record?.({
      sessionId: "sess-hooks",
      role: "user",
      content: "password=hunter2hunter2",
    });
    expect(store.list()).toHaveLength(2);
    store.close();
  });

  test("RouterLoop.run threads memoryScope into recall and both records", async () => {
    const endpoint: ModelEndpoint = {
      baseUrl: "https://example.invalid",
      apiKey: "test-key",
      protocol: "openai-chat",
    };
    const recallContexts: MemoryHookContext[] = [];
    const recorded: MemoryHookEntry[] = [];
    const seenMessages: string[] = [];
    const memoryHooks: MemoryHooks = {
      recall: (_query: string, context: MemoryHookContext) => {
        recallContexts.push(context);
        return ["routerfact"];
      },
      record: (entry: MemoryHookEntry) => {
        recorded.push(entry);
      },
    };
    const modelClient: ModelClient = createFakeModelClient(
      (_endpointArg, request) => {
        for (const message of request.messages) {
          seenMessages.push(`${message.role}:${message.content}`);
        }
        return [
          { type: "text_delta", text: "okay" },
          { type: "done", finishReason: "stop" },
        ] satisfies ModelEvent[];
      },
    );
    const router = new RouterLoop({
      modelClient,
      endpoint,
      model: "fake-model",
      toolRegistry: new ToolRegistry(),
      sink: { publish: () => {} },
      memoryHooks,
      now: () => new Date("2026-12-11T12:00:00.000Z"),
    });

    const scope: MemoryScope = { kind: "chat", id: "telegram:42" };
    const result = await router.run({
      sessionId: "sess-router",
      userText: "routerterm question",
      memoryScope: scope,
    });
    expect(result.status).toBe("completed");
    expect(seenMessages.some((line) => line.includes("routerfact"))).toBe(true);
    expect(recallContexts).toEqual([
      { sessionId: "sess-router", turn: 0, scope },
    ]);
    expect(recorded).toEqual([
      { sessionId: "sess-router", role: "user", content: "routerterm question", scope },
      { sessionId: "sess-router", role: "assistant", content: "okay", scope },
    ]);

    // Without a scope, the property is omitted (exact-optional safe).
    recallContexts.length = 0;
    recorded.length = 0;
    const plain = await router.run({
      sessionId: "sess-router",
      userText: "plain question",
    });
    expect(plain.status).toBe("completed");
    expect(recallContexts).toEqual([{ sessionId: "sess-router", turn: 0 }]);
    expect(recorded[0] !== undefined && "scope" in recorded[0]).toBe(false);
    expect(recorded[1] !== undefined && "scope" in recorded[1]).toBe(false);
  });

  test("SessionService.sendMessage threads memoryScope to the runner", async () => {
    const captured: Array<RouterRunInput & { sink: unknown }> = [];
    const runner: SessionRunner = async (input) => {
      captured.push(input);
      return { status: "completed", text: "hi", turns: 1, toolCalls: 0 };
    };
    let counter = 0;
    const service = new SessionService({
      runner,
      now: () => new Date("2026-12-11T12:00:00.000Z"),
      idFactory: () => `id-${(counter += 1)}`,
    });
    const { session } = await service.createSession();

    const scope: MemoryScope = { kind: "user", id: "telegram:7" };
    await service.sendMessage(
      session.id,
      { content: "hello routing" },
      { memoryScope: scope },
    );
    expect(captured[0]?.memoryScope).toEqual(scope);
    expect(captured[0]?.userText).toBe("hello routing");

    await service.sendMessage(session.id, { content: "plain again" });
    expect(captured[1] !== undefined && "memoryScope" in captured[1]).toBe(false);
  });
});

describe("cross-scope sharing and memory tools", () => {
  test("user-scope DM facts are mirrored to shared and recallable from another chat", async () => {
    const store = openMemoryStore(":memory:");
    try {
      const hooks = createMemoryHooks(store);
      await hooks.record?.({
        sessionId: "s-lark",
        role: "user",
        content: "The Aurora launch moved to Friday",
        scope: { kind: "user", id: "lark:user-9" },
      });
      // Recalled from a Telegram chat scope: found via the shared tier.
      const found = store.recall("Aurora launch Friday", CHAT_B);
      expect(found.join("\n")).toContain("Aurora launch moved to Friday");
      // Group chat content is NOT promoted to shared.
      await hooks.record?.({
        sessionId: "s-group",
        role: "user",
        content: "Group secret roadmap codename Nebula",
        scope: CHAT_A,
      });
      expect(store.recall("Nebula roadmap", CHAT_B).join(" ")).not.toContain("Nebula");
      expect(store.recall("Nebula roadmap", CHAT_A).join(" ")).toContain("Nebula");
    } finally {
      store.close();
    }
  });

  test("memory_remember with share=true is findable from other scopes; without it stays scoped", async () => {
    const store = openMemoryStore(":memory:");
    try {
      const remember = createMemoryRememberTool({ store, scope: CHAT_A, sessionId: "s1" });
      const sharedResult = await remember.handler(
        { content: "Budget approved for Project Falcon", share: true },
        {},
      );
      expect(String(sharedResult)).toContain("Memorized");
      const found = store.recall("Project Falcon budget", CHAT_B);
      expect(found.join("\n")).toContain("Project Falcon");

      await remember.handler({ content: "Chat A private codename Otter" }, {});
      expect(store.recall("Otter codename", CHAT_B).join(" ")).not.toContain("Otter");
      expect(store.recall("Otter codename", CHAT_A).join(" ")).toContain("Otter");
    } finally {
      store.close();
    }
  });

  test("memory_search returns Markdown and respects the bound scope", async () => {
    const store = openMemoryStore(":memory:");
    try {
      store.record({
        sessionId: "s1",
        role: "user",
        content: "Aurora migration checklist is ready",
      });
      const search = createMemorySearchTool({ store, scope: CHAT_A });
      const out = String(await search.handler({ query: "Aurora migration" }, {}));
      expect(out).toContain('## Memories matching "Aurora migration"');
      expect(out).toContain("- [local:local");
      expect(out).toContain("Aurora migration checklist is ready");
      expect(String(await search.handler({ query: "nonexistenttopic" }, {}))).toBe(
        "No memories found.",
      );
      expect(() => search.handler({ query: "  " }, {})).toThrow(/non-empty/);
    } finally {
      store.close();
    }
  });

  test("memory_remember refuses secret-shaped content without echoing it", async () => {
    const store = openMemoryStore(":memory:");
    try {
      const remember = createMemoryRememberTool({ store, sessionId: "s1" });
      const out = String(
        await remember.handler({ content: "my api_key = supersecretvalue123" }, {}),
      );
      expect(out).toContain("Not stored");
      expect(out).not.toContain("supersecretvalue123");
      expect(store.list()).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("exportMarkdown groups by scope chronologically and handles empty store", () => {
    const store = openMemoryStore(":memory:", {
      now: () => new Date("2026-12-11T12:00:00.000Z"),
    });
    try {
      expect(store.exportMarkdown()).toContain("No memories recorded yet.");
      store.record({ sessionId: "s1", role: "user", content: "first fact" });
      store.record({
        scope: CHAT_A,
        sessionId: "s2",
        role: "assistant",
        content: "second fact\nwith two lines",
      });
      const md = store.exportMarkdown();
      expect(md).toContain("# Long-term memory");
      expect(md).toContain("2 entries");
      expect(md).toContain("## local:local");
      expect(md).toContain("## chat:telegram:111");
      expect(md).toContain("(assistant) second fact");
      expect(md).toContain("  with two lines");
      const scoped = store.exportMarkdown(LOCAL);
      expect(scoped).toContain("first fact");
      expect(scoped).not.toContain("second fact");
    } finally {
      store.close();
    }
  });
});
