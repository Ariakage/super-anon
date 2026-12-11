import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ModelRegistryError,
  loadModelRegistry,
  modelRegistryPath,
  parseModelRegistry,
} from "../src/runtime/model-registry/index.ts";

function parseError(input: unknown): ModelRegistryError {
  try {
    parseModelRegistry(input);
  } catch (error) {
    if (error instanceof ModelRegistryError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected parseModelRegistry to throw");
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "anon-model-registry-"));
}

describe("parseModelRegistry", () => {
  test("accepts a valid registry", () => {
    const registry = parseModelRegistry({
      models: [
        {
          id: "example-a",
          benchmarks: { coding: 80, math: 72.5 },
          cost: {
            inputUsdPerMillionTokens: 1,
            outputUsdPerMillionTokens: 4,
            perRequestUsd: 0.002,
          },
          latency: {
            timeToFirstTokenMs: 250,
            outputTokensPerSecond: 80,
          },
        },
        { id: "example-b" },
      ],
    });

    expect(registry).toEqual({
      models: [
        {
          id: "example-a",
          benchmarks: { coding: 80, math: 72.5 },
          cost: {
            inputUsdPerMillionTokens: 1,
            outputUsdPerMillionTokens: 4,
            perRequestUsd: 0.002,
          },
          latency: {
            timeToFirstTokenMs: 250,
            outputTokensPerSecond: 80,
          },
        },
        { id: "example-b" },
      ],
    });
  });

  test("the shipped example file parses", async () => {
    const examplePath = join(
      import.meta.dir,
      "..",
      "src",
      "runtime",
      "model-registry",
      "models.example.json",
    );
    const text = await readFile(examplePath, "utf8");
    const parsed: unknown = JSON.parse(text);

    const registry = parseModelRegistry(parsed);

    expect(registry.models).toHaveLength(3);
    for (const model of registry.models) {
      expect(model.id.startsWith("example-")).toBe(true);
    }
  });

  test("rejects duplicate ids", () => {
    const error = parseError({
      models: [{ id: "example-a" }, { id: "example-a" }],
    });

    expect(error.issues.join("\n")).toContain("duplicates");
    expect(error.issues.join("\n")).toContain('"example-a"');
  });

  test("rejects a negative cost", () => {
    const error = parseError({
      models: [
        {
          id: "example-a",
          cost: { inputUsdPerMillionTokens: -1 },
        },
      ],
    });

    expect(error.issues.join("\n")).toContain(
      "models[0].cost.inputUsdPerMillionTokens",
    );
  });

  test("rejects an unknown entry key", () => {
    const error = parseError({
      models: [{ id: "example-a", vendor: "example" }],
    });

    expect(error.issues.join("\n")).toContain(
      'models[0] has unknown key "vendor"',
    );
  });

  test("rejects a non-number benchmark value", () => {
    const error = parseError({
      models: [
        {
          id: "example-a",
          benchmarks: { coding: "very good" },
        },
      ],
    });

    expect(error.issues.join("\n")).toContain(
      'models[0].benchmarks["coding"]',
    );
  });

  test("collects multiple issues in a single throw", () => {
    const error = parseError({
      extra: true,
      models: [
        { id: "  ", unknownField: 1 },
        { id: "example-a", benchmarks: { math: -5 } },
        { id: "example-a" },
      ],
    });

    expect(error).toBeInstanceOf(ModelRegistryError);
    expect(error.issues.length).toBeGreaterThanOrEqual(4);
    const joined = error.issues.join("\n");
    expect(joined).toContain('root has unknown key "extra"');
    expect(joined).toContain("models[0].id must be a non-empty string");
    expect(joined).toContain('models[0] has unknown key "unknownField"');
    expect(joined).toContain('models[1].benchmarks["math"]');
    expect(joined).toContain("duplicates");
  });

  test("rejects a non-object root and a missing models array", () => {
    expect(parseError(null).issues.join("\n")).toContain(
      "root must be a plain object",
    );
    expect(parseError([]).issues.join("\n")).toContain(
      "root must be a plain object",
    );
    expect(parseError({}).issues.join("\n")).toContain(
      "root.models is required",
    );
  });
});

describe("modelRegistryPath", () => {
  test("XDG_CONFIG_HOME takes precedence over ~/.config", () => {
    expect(
      modelRegistryPath({ XDG_CONFIG_HOME: "/tmp/xdg-config" }, "/home/user"),
    ).toBe(join("/tmp/xdg-config", "anon", "models.json"));
  });

  test("falls back to ~/.config when XDG_CONFIG_HOME is unset or empty", () => {
    const expected = join("/home/user", ".config", "anon", "models.json");
    expect(modelRegistryPath({}, "/home/user")).toBe(expected);
    expect(modelRegistryPath({ XDG_CONFIG_HOME: "" }, "/home/user")).toBe(
      expected,
    );
    expect(modelRegistryPath({ XDG_CONFIG_HOME: "   " }, "/home/user")).toBe(
      expected,
    );
  });
});

describe("loadModelRegistry", () => {
  test("a missing file yields an empty registry", async () => {
    const dir = await tempDir();
    try {
      const registry = await loadModelRegistry({
        path: join(dir, "models.json"),
      });
      expect(registry).toEqual({ models: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("loads and validates a registry file from disk", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "models.json");
      await writeFile(
        path,
        JSON.stringify({ models: [{ id: "example-on-disk" }] }),
        "utf8",
      );

      const registry = await loadModelRegistry({ path });

      expect(registry).toEqual({ models: [{ id: "example-on-disk" }] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("invalid JSON throws a ModelRegistryError naming the path", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "models.json");
      await writeFile(path, "{ not json", "utf8");

      let caught: unknown;
      try {
        await loadModelRegistry({ path });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ModelRegistryError);
      if (caught instanceof ModelRegistryError) {
        expect(caught.issues.join("\n")).toContain(path);
        expect(caught.issues.join("\n")).toContain("invalid JSON");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("schema-invalid content propagates the parse issues", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "models.json");
      await writeFile(
        path,
        JSON.stringify({ models: [{ id: "" }] }),
        "utf8",
      );

      await expect(loadModelRegistry({ path })).rejects.toBeInstanceOf(
        ModelRegistryError,
      );
      await expect(loadModelRegistry({ path })).rejects.toThrow(
        /models\[0\]\.id/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
