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
