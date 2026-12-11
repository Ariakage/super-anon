import { describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseModelRegistry } from "../src/runtime/model-registry/index.ts";
import {
  AnonSettingsError,
  defaultAnonSettingsPath,
  loadAnonSettings,
  parseAnonSettings,
  saveAnonSettings,
} from "../src/runtime/settings/index.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "anon-settings-"));
}

describe("parseAnonSettings", () => {
  test("accepts a full settings object", () => {
    expect(
      parseAnonSettings({
        routerModel: "openai/gpt-x",
        defaultEffort: "high",
        modelEfforts: { "openai/gpt-x": "xhigh", "local/small": "low" },
      }),
    ).toEqual({
      routerModel: "openai/gpt-x",
      defaultEffort: "high",
      modelEfforts: { "openai/gpt-x": "xhigh", "local/small": "low" },
    });
  });

  test("accepts acpHarnesses entries and rejects bad names/commands/permissions", () => {
    expect(
      parseAnonSettings({
        acpHarnesses: {
          codex: { command: ["codex-acp"], permission: "allow" },
          pi: { command: ["pi-acp"], cwd: "/tmp/ws" },
        },
      }).acpHarnesses?.["codex"]?.permission,
    ).toBe("allow");
    expect(() =>
      parseAnonSettings({ acpHarnesses: { "Bad Name": { command: ["x"] } } }),
    ).toThrow(/acpHarnesses/);
    expect(() =>
      parseAnonSettings({ acpHarnesses: { ok: { command: [] } } }),
    ).toThrow(/command/);
    expect(() =>
      parseAnonSettings({
        acpHarnesses: { ok: { command: ["x"], permission: "sometimes" } },
      }),
    ).toThrow(/permission/);
    expect(() =>
      parseAnonSettings({
        acpHarnesses: { ok: { command: ["x"], bogus: 1 } },
      }),
    ).toThrow(/unknown key/);
  });

  test("collects issues for bad effort, blank router, unknown keys", () => {
    let caught: unknown;
    try {
      parseAnonSettings({ routerModel: " ", defaultEffort: "turbo", extra: 1 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AnonSettingsError);
    const issues = caught instanceof AnonSettingsError ? caught.issues.join("\n") : "";
    expect(issues).toContain("routerModel");
    expect(issues).toContain("defaultEffort");
    expect(issues).toContain("unknown key");
  });

  test("accepts a valid watchdog section (full, partial, and empty)", () => {
    expect(
      parseAnonSettings({
        watchdog: { idleTimeoutMs: 600_000, maxRunMs: 7_200_000, intervalMs: 30_000 },
      }),
    ).toEqual({
      watchdog: { idleTimeoutMs: 600_000, maxRunMs: 7_200_000, intervalMs: 30_000 },
    });
    expect(parseAnonSettings({ watchdog: { idleTimeoutMs: 1000 } })).toEqual({
      watchdog: { idleTimeoutMs: 1000 },
    });
    expect(parseAnonSettings({ watchdog: {} })).toEqual({ watchdog: {} });
  });

  test("rejects watchdog unknown keys and non-positive/non-finite values", () => {
    const issuesOf = (input: unknown): string => {
      try {
        parseAnonSettings(input);
      } catch (error) {
        expect(error).toBeInstanceOf(AnonSettingsError);
        return error instanceof AnonSettingsError ? error.issues.join("\n") : "";
      }
      throw new Error("expected parseAnonSettings to throw");
    };

    expect(issuesOf({ watchdog: { bogus: 1 } })).toContain(
      'watchdog has unknown key "bogus"',
    );
    expect(issuesOf({ watchdog: { idleTimeoutMs: 0 } })).toContain(
      "watchdog.idleTimeoutMs",
    );
    expect(issuesOf({ watchdog: { maxRunMs: -5 } })).toContain(
      "watchdog.maxRunMs",
    );
    expect(issuesOf({ watchdog: { intervalMs: Number.NaN } })).toContain(
      "watchdog.intervalMs",
    );
    expect(issuesOf({ watchdog: { idleTimeoutMs: Number.POSITIVE_INFINITY } })).toContain(
      "watchdog.idleTimeoutMs",
    );
    expect(issuesOf({ watchdog: "soon" })).toContain(
      "watchdog must be a plain object",
    );
    // Issues are collected, not fail-fast:
    const all = issuesOf({
      watchdog: { idleTimeoutMs: 0, maxRunMs: -1, bogus: true },
    });
    expect(all).toContain("watchdog.idleTimeoutMs");
    expect(all).toContain("watchdog.maxRunMs");
    expect(all).toContain('watchdog has unknown key "bogus"');
  });
});

describe("settings load/save", () => {
  test("missing file loads defaults; save round-trips with mode 0600", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "settings.json");
      expect(await loadAnonSettings({ path })).toEqual({});
      const saved = await saveAnonSettings(path, {
        routerModel: "m-1",
        defaultEffort: "medium",
      });
      expect(saved).toEqual({ routerModel: "m-1", defaultEffort: "medium" });
      expect(await loadAnonSettings({ path })).toEqual(saved);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(saved);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("invalid JSON throws naming the path", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "settings.json");
      await writeFile(path, "{ nope", "utf8");
      await expect(loadAnonSettings({ path })).rejects.toThrow(/invalid JSON/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("default path honors XDG_CONFIG_HOME", () => {
    expect(defaultAnonSettingsPath({ XDG_CONFIG_HOME: "/tmp/xdg" }, "/home/u")).toBe(
      join("/tmp/xdg", "anon", "settings.json"),
    );
    expect(defaultAnonSettingsPath({}, "/home/u")).toBe(
      join("/home/u", ".config", "anon", "settings.json"),
    );
  });
});

describe("registry tags and effort", () => {
  test("parses tags and effort, trims tags, rejects duplicates and bad effort", () => {
    const registry = parseModelRegistry({
      models: [{ id: "m1", tags: [" fast ", "coding"], effort: "high" }],
    });
    expect(registry.models[0]?.tags).toEqual(["fast", "coding"]);
    expect(registry.models[0]?.effort).toBe("high");

    expect(() =>
      parseModelRegistry({ models: [{ id: "m1", tags: ["fast", "fast"] }] }),
    ).toThrow(/duplicates/);
    expect(() =>
      parseModelRegistry({ models: [{ id: "m1", effort: "turbo" }] }),
    ).toThrow(/effort/);
    expect(() =>
      parseModelRegistry({ models: [{ id: "m1", tags: "fast" }] }),
    ).toThrow(/tags/);
  });
});
