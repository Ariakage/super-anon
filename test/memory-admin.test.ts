import { describe, expect, test } from "bun:test";
import { openMemoryStore } from "../src/runtime/index.ts";
import type { MemoryScope, MemoryStore } from "../src/runtime/index.ts";
import { createModelAdmin } from "../src/server/composition.ts";

const LOCAL: MemoryScope = { kind: "local", id: "local" };
const ALICE: MemoryScope = { kind: "user", id: "alice" };
const CHAT: MemoryScope = { kind: "chat", id: "telegram:111" };

function recordOk(
  store: MemoryStore,
  content: string,
  scope?: MemoryScope,
): string {
  const result = store.record({
    sessionId: "test-session",
    role: "user",
    content,
    ...(scope !== undefined ? { scope } : {}),
  });
  if (!result.recorded) {
    throw new Error(`expected record to succeed, got refusal: ${result.reason}`);
  }
  return result.id;
}

function makeAdmin(store?: MemoryStore) {
  return createModelAdmin({
    settingsPath: "/unused/settings.json",
    registryPath: "/unused/models.json",
    ...(store !== undefined ? { memoryStore: store } : {}),
  });
}

describe("createModelAdmin memory operations", () => {
  test("listMemory returns all memories and filters by scope", async () => {
    const store = openMemoryStore(":memory:");
    try {
      const localId = recordOk(store, "local bakery fact", LOCAL);
      const aliceId = recordOk(store, "alice prefers jasmine tea", ALICE);
      const chatId = recordOk(store, "chat group lunch plan", CHAT);
      const admin = makeAdmin(store);

      const all = await admin.listMemory();
      expect(all).toHaveLength(3);
      expect(all.map((m) => m.id).sort()).toEqual(
        [localId, aliceId, chatId].sort(),
      );

      const aliceOnly = await admin.listMemory(ALICE);
      expect(aliceOnly).toHaveLength(1);
      expect(aliceOnly[0]).toMatchObject({
        id: aliceId,
        scopeKind: "user",
        scopeId: "alice",
        content: "alice prefers jasmine tea",
      });

      const none = await admin.listMemory({ kind: "user", id: "bob" });
      expect(none).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("exportMemoryMarkdown scoped contains only that scope", async () => {
    const store = openMemoryStore(":memory:");
    try {
      recordOk(store, "local bakery fact", LOCAL);
      recordOk(store, "alice prefers jasmine tea", ALICE);
      const admin = makeAdmin(store);

      const scoped = await admin.exportMemoryMarkdown(ALICE);
      expect(scoped).toContain("alice prefers jasmine tea");
      expect(scoped).toContain("user:alice");
      expect(scoped).not.toContain("local bakery fact");

      const all = await admin.exportMemoryMarkdown();
      expect(all).toContain("local bakery fact");
      expect(all).toContain("alice prefers jasmine tea");
    } finally {
      store.close();
    }
  });

  test("deleteMemory removes the record and its recall; second delete is false", async () => {
    const store = openMemoryStore(":memory:");
    try {
      const id = recordOk(store, "forgettable giraffe noodle shop", LOCAL);
      recordOk(store, "keeper lighthouse note", LOCAL);
      const admin = makeAdmin(store);

      expect(store.recall("giraffe", LOCAL)).toHaveLength(1);
      await expect(admin.deleteMemory(id)).resolves.toBe(true);
      await expect(admin.deleteMemory(id)).resolves.toBe(false);
      await expect(admin.deleteMemory("no-such-id")).resolves.toBe(false);

      expect(store.recall("giraffe", LOCAL)).toEqual([]);
      const remaining = await admin.listMemory(LOCAL);
      expect(remaining.map((m) => m.content)).toEqual([
        "keeper lighthouse note",
      ]);
    } finally {
      store.close();
    }
  });

  test("memory methods reject when no memory store is configured", async () => {
    const admin = makeAdmin();
    await expect(admin.listMemory()).rejects.toThrow(/not configured/);
    await expect(admin.deleteMemory("x")).rejects.toThrow(/not configured/);
    await expect(admin.exportMemoryMarkdown()).rejects.toThrow(/not configured/);
  });
});
