import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultServerStateFilePath,
  discoverServer,
} from "../src/client/discovery.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "anon-discovery-"));
}

describe("discoverServer", () => {
  test("finds a live server from a state file", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "server.json");
      await writeFile(
        path,
        JSON.stringify({ pid: 4242, port: 31337, token: "tok-1", startedAt: "x" }),
        "utf8",
      );
      expect(await discoverServer({ stateFilePath: path, isPidAlive: () => true })).toEqual({
        baseUrl: "http://127.0.0.1:31337",
        token: "tok-1",
        port: 31337,
        pid: 4242,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("returns null for a dead pid, missing file, malformed JSON, or missing token", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "server.json");
      expect(await discoverServer({ stateFilePath: path })).toBeNull();

      await writeFile(path, "{ not json", "utf8");
      expect(await discoverServer({ stateFilePath: path })).toBeNull();

      await writeFile(
        path,
        JSON.stringify({ pid: 4242, port: 31337, token: "tok-1" }),
        "utf8",
      );
      expect(
        await discoverServer({ stateFilePath: path, isPidAlive: () => false }),
      ).toBeNull();

      await writeFile(path, JSON.stringify({ pid: 4242, port: 31337 }), "utf8");
      expect(
        await discoverServer({ stateFilePath: path, isPidAlive: () => true }),
      ).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("default state path honors XDG_CONFIG_HOME", () => {
    expect(
      defaultServerStateFilePath({ XDG_CONFIG_HOME: "/tmp/xdg" }, "/home/user"),
    ).toBe(join("/tmp/xdg", "anon", "server.json"));
    expect(defaultServerStateFilePath({}, "/home/user")).toBe(
      join("/home/user", ".config", "anon", "server.json"),
    );
  });
});
