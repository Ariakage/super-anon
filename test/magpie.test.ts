import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MagpieConfigError,
  createMagpieWatcher,
  loadMagpieConfig,
  magpieConfigPath,
  magpieConfigPaths,
  parseMagpieConfig,
  magpieConfigToModelEndpoints,
} from "../src/runtime/magpie/index.ts";
import type {
  MagpieConfig,
  WatchFn,
} from "../src/runtime/magpie/index.ts";

const SENTINEL_KEY = "sentinel-api-key-do-not-leak";

function parseError(input: unknown): MagpieConfigError {
  try {
    parseMagpieConfig(input);
  } catch (error) {
    if (error instanceof MagpieConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected parseMagpieConfig to throw");
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "anon-magpie-"));
}

function validConfigJson(models: unknown): string {
  return JSON.stringify({
    baseUrl: "http://127.0.0.1:3425/v1",
    apiKey: "magpie-anon",
    models,
  });
}

interface FakeWatch {
  closed: boolean;
  path: string;
  trigger(): void;
  watchFn: WatchFn;
}

function createFakeWatch(): FakeWatch {
  let listener: (() => void) | undefined;
  const fake: FakeWatch = {
    closed: false,
    path: "",
    trigger: () => {
      listener?.();
    },
    watchFn: (path, cb) => {
      fake.path = path;
      listener = cb;
      return {
        close: () => {
          fake.closed = true;
        },
      };
    },
  };
  return fake;
}

type Change = { next: MagpieConfig | null; previous: MagpieConfig | null };

describe("parseMagpieConfig", () => {
  test("accepts the canonical shape", () => {
    const config = parseMagpieConfig({
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: "magpie-anon",
      models: [
        { id: "openai/gpt-example", protocol: "openai-chat" },
        { id: "anthropic/claude-example" },
      ],
    });

    expect(config).toEqual({
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: "magpie-anon",
      models: [
        { id: "openai/gpt-example", protocol: "openai-chat" },
        { id: "anthropic/claude-example" },
      ],
    });
  });

  test("accepts alias keys, string models, and object models by name/model", () => {
    const config = parseMagpieConfig({
      gatewayUrl: "http://127.0.0.1:3425/v1",
      key: "magpie-anon",
      models: [
        "openai/gpt-example",
        { name: "anthropic/claude-example", protocol: "anthropic-messages" },
        { model: "google/gemini-example", protocol: "gemini" },
      ],
      futureTopLevelKey: { tolerated: true },
    });

    expect(config).toEqual({
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: "magpie-anon",
      models: [
        { id: "openai/gpt-example" },
        { id: "anthropic/claude-example", protocol: "anthropic-messages" },
        { id: "google/gemini-example", protocol: "gemini" },
      ],
    });
  });

  test("the first present alias wins", () => {
    const config = parseMagpieConfig({
      baseUrl: "http://canonical.example/v1",
      gatewayUrl: "http://alias.example/v1",
      apiKey: "canonical-key",
      key: "alias-key",
      models: [],
    });

    expect(config.baseUrl).toBe("http://canonical.example/v1");
    expect(config.apiKey).toBe("canonical-key");
  });

  test("missing baseUrl, apiKey, and models are all reported", () => {
    const error = parseError({});

    const joined = error.issues.join("\n");
    expect(joined).toContain("root.baseUrl is required");
    expect(joined).toContain("root.apiKey is required");
    expect(joined).toContain("root.models is required");
  });

  test("invalid protocol, duplicate ids, and bad entries are reported", () => {
    const error = parseError({
      baseUrl: "http://127.0.0.1:3425/v1",
      apiKey: SENTINEL_KEY,
      models: [
        { id: "example-a", protocol: "carrier-pigeon" },
        "example-a",
        42,
        "   ",
        {},
      ],
    });

    const joined = error.issues.join("\n");
    expect(joined).toContain("models[0].protocol");
    expect(joined).toContain("duplicates");
    expect(joined).toContain('models[1].id duplicates models[0].id "example-a"');
    expect(joined).toContain(
      "models[2] must be a non-empty string or a plain object",
    );
    expect(joined).toContain("models[3] must be a non-empty string");
    expect(joined).toContain("models[4].id is required");
    expect(error.message).not.toContain(SENTINEL_KEY);
    expect(joined).not.toContain(SENTINEL_KEY);
  });

  test("error text never contains an apiKey value", () => {
    const error = parseError({
      apiKey: SENTINEL_KEY,
      models: [{ id: "example-a", protocol: "nope" }],
    });

    expect(error.message).not.toContain(SENTINEL_KEY);
    expect(error.issues.join("\n")).not.toContain(SENTINEL_KEY);
    expect(error.issues.join("\n")).toContain("root.baseUrl is required");
  });

  test("rejects a non-object root and a non-array models", () => {
    expect(parseError(null).issues.join("\n")).toContain(
      "root must be a plain object",
    );
    expect(parseError([]).issues.join("\n")).toContain(
      "root must be a plain object",
    );
    expect(
      parseError({ baseUrl: "http://x/v1", apiKey: "k", models: "all" }).issues.join(
        "\n",
      ),
    ).toContain("root.models must be an array");
  });
});

describe("magpieConfigPath", () => {
  test("XDG_CONFIG_HOME takes precedence over ~/.config", () => {
    expect(
      magpieConfigPath({ XDG_CONFIG_HOME: "/tmp/xdg-config" }, "/home/user"),
    ).toBe(join("/tmp/xdg-config", "anon", "magpie.json"));
  });

  test("falls back to ~/.config when XDG_CONFIG_HOME is unset or empty", () => {
    const expected = join("/home/user", ".config", "anon", "magpie.json");
    expect(magpieConfigPath({}, "/home/user")).toBe(expected);
    expect(magpieConfigPath({ XDG_CONFIG_HOME: "" }, "/home/user")).toBe(
      expected,
    );
    expect(magpieConfigPath({ XDG_CONFIG_HOME: "   " }, "/home/user")).toBe(
      expected,
    );
  });

  test("candidates are XDG first, then the ~/.config fallback", () => {
    expect(magpieConfigPaths({ XDG_CONFIG_HOME: "/tmp/xdg-config" }, "/home/user")).toEqual([
      join("/tmp/xdg-config", "anon", "magpie.json"),
      join("/home/user", ".config", "anon", "magpie.json"),
    ]);
    expect(magpieConfigPaths({}, "/home/user")).toEqual([
      join("/home/user", ".config", "anon", "magpie.json"),
    ]);
  });

  test("candidates deduplicate when XDG_CONFIG_HOME is ~/.config", () => {
    expect(
      magpieConfigPaths({ XDG_CONFIG_HOME: "/home/user/.config" }, "/home/user"),
    ).toEqual([join("/home/user", ".config", "anon", "magpie.json")]);
  });
});

describe("loadMagpieConfig", () => {
  test("a missing file yields null (not connected)", async () => {
    const dir = await tempDir();
    try {
      expect(await loadMagpieConfig({ path: join(dir, "magpie.json") })).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("loads and validates a config file from disk", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "magpie.json");
      await writeFile(path, validConfigJson(["example-a"]), "utf8");

      expect(await loadMagpieConfig({ path })).toEqual({
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "magpie-anon",
        models: [{ id: "example-a" }],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("invalid JSON throws a MagpieConfigError naming the path", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "magpie.json");
      await writeFile(path, "{ not json", "utf8");

      let caught: unknown;
      try {
        await loadMagpieConfig({ path });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(MagpieConfigError);
      if (caught instanceof MagpieConfigError) {
        expect(caught.issues.join("\n")).toContain(path);
        expect(caught.issues.join("\n")).toContain("invalid JSON");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("schema-invalid content throws a MagpieConfigError naming the path", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "magpie.json");
      await writeFile(
        path,
        JSON.stringify({ baseUrl: "http://x/v1", models: [] }),
        "utf8",
      );

      const failure = loadMagpieConfig({ path });
      await expect(failure).rejects.toBeInstanceOf(MagpieConfigError);
      await expect(failure).rejects.toThrow(new RegExp(path.replaceAll("\\", "\\\\")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("loadMagpieConfig path fallback", () => {
  test("uses the ~/.config file when the XDG file is absent", async () => {
    const dir = await tempDir();
    try {
      const home = join(dir, "home");
      const xdg = join(dir, "xdg");
      const fallbackPath = join(home, ".config", "anon", "magpie.json");
      await mkdir(join(home, ".config", "anon"), { recursive: true });
      await writeFile(fallbackPath, validConfigJson(["example-fallback"]), "utf8");

      expect(await loadMagpieConfig({ env: { XDG_CONFIG_HOME: xdg }, home })).toEqual({
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "magpie-anon",
        models: [{ id: "example-fallback" }],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the XDG file wins when both candidates exist", async () => {
    const dir = await tempDir();
    try {
      const home = join(dir, "home");
      const xdg = join(dir, "xdg");
      await mkdir(join(home, ".config", "anon"), { recursive: true });
      await mkdir(join(xdg, "anon"), { recursive: true });
      await writeFile(
        join(home, ".config", "anon", "magpie.json"),
        validConfigJson(["example-fallback"]),
        "utf8",
      );
      await writeFile(
        join(xdg, "anon", "magpie.json"),
        validConfigJson(["example-xdg"]),
        "utf8",
      );

      const config = await loadMagpieConfig({ env: { XDG_CONFIG_HOME: xdg }, home });
      expect(config?.models).toEqual([{ id: "example-xdg" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an existing but invalid XDG file throws instead of falling through", async () => {
    const dir = await tempDir();
    try {
      const home = join(dir, "home");
      const xdg = join(dir, "xdg");
      await mkdir(join(home, ".config", "anon"), { recursive: true });
      await mkdir(join(xdg, "anon"), { recursive: true });
      await writeFile(
        join(home, ".config", "anon", "magpie.json"),
        validConfigJson(["example-fallback"]),
        "utf8",
      );
      await writeFile(join(xdg, "anon", "magpie.json"), "{ not json", "utf8");

      await expect(
        loadMagpieConfig({ env: { XDG_CONFIG_HOME: xdg }, home }),
      ).rejects.toBeInstanceOf(MagpieConfigError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("magpieConfigToModelEndpoints", () => {
  const config: MagpieConfig = {
    baseUrl: "http://127.0.0.1:3425/v1",
    apiKey: "magpie-anon",
    models: [
      { id: "example-a", protocol: "openai-chat" },
      { id: "example-b" },
      { id: "example-c", protocol: "gemini" },
      { id: "example-d" },
    ],
  };

  test("null config yields no endpoints", () => {
    expect(magpieConfigToModelEndpoints(null)).toEqual([]);
    expect(magpieConfigToModelEndpoints(null, () => "openai-chat")).toEqual([]);
  });

  test("model protocol wins, protocolFor fills gaps, unmapped are skipped", () => {
    const endpoints = magpieConfigToModelEndpoints(config, (model) => {
      // example-a states its own protocol, so this must not override it.
      return model.id === "example-b" || model.id === "example-a"
        ? "anthropic-messages"
        : undefined;
    });

    expect(endpoints).toEqual([
      {
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "magpie-anon",
        protocol: "openai-chat",
      },
      {
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "magpie-anon",
        protocol: "anthropic-messages",
      },
      {
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "magpie-anon",
        protocol: "gemini",
      },
    ]);
  });

  test("without protocolFor, models with no stated protocol are skipped", () => {
    expect(
      magpieConfigToModelEndpoints(config).map((endpoint) => endpoint.protocol),
    ).toEqual(["openai-chat", "gemini"]);
  });
});

describe("createMagpieWatcher", () => {
  test("start loads the initial config; an invalid initial file throws", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "magpie.json");
      await writeFile(path, "{ not json", "utf8");
      const fake = createFakeWatch();
      const watcher = createMagpieWatcher({
        path,
        debounceMs: 5,
        watchFn: fake.watchFn,
      });

      await expect(watcher.start()).rejects.toBeInstanceOf(MagpieConfigError);
      expect(watcher.current()).toBeNull();
      await watcher.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("applies valid changes, keeps last valid on invalid files, fires null on delete, and stop prevents events", async () => {
    const dir = await tempDir();
    const path = join(dir, "magpie.json");
    const fake = createFakeWatch();
    const watcher = createMagpieWatcher({
      path,
      debounceMs: 5,
      watchFn: fake.watchFn,
    });

    const changes: Change[] = [];
    const errors: unknown[] = [];
    let resolveChange: ((change: Change) => void) | undefined;
    let resolveError: ((error: unknown) => void) | undefined;
    watcher.onChange((next, previous) => {
      const change = { next, previous };
      changes.push(change);
      resolveChange?.(change);
      resolveChange = undefined;
    });
    watcher.onError((error) => {
      errors.push(error);
      resolveError?.(error);
      resolveError = undefined;
    });

    const nextChange = (): Promise<Change> =>
      new Promise((resolve) => {
        resolveChange = resolve;
      });
    const nextError = (): Promise<unknown> =>
      new Promise((resolve) => {
        resolveError = resolve;
      });

    try {
      await writeFile(path, validConfigJson(["example-a"]), "utf8");
      const initial = await watcher.start();
      const first: MagpieConfig = {
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "magpie-anon",
        models: [{ id: "example-a" }],
      };
      expect(initial).toEqual(first);
      expect(watcher.current()).toEqual(first);
      expect(fake.path).toBe(path);
      expect(changes).toEqual([]);

      // Valid change: onChange(next, previous), current() follows.
      await writeFile(path, validConfigJson(["example-b"]), "utf8");
      const second: MagpieConfig = { ...first, models: [{ id: "example-b" }] };
      const changedPromise = nextChange();
      fake.trigger();
      const changed = await changedPromise;
      expect(changed).toEqual({ next: second, previous: first });
      expect(watcher.current()).toEqual(second);

      // Invalid file: onError, current() unchanged, no onChange.
      await writeFile(path, "{ not json", "utf8");
      const errorPromise = nextError();
      fake.trigger();
      const error = await errorPromise;
      expect(error).toBeInstanceOf(MagpieConfigError);
      expect(watcher.current()).toEqual(second);
      expect(changes).toHaveLength(1);
      expect(errors).toHaveLength(1);

      // Deleted file: disconnection - onChange(null, previous).
      await rm(path);
      const deletedPromise = nextChange();
      fake.trigger();
      const deleted = await deletedPromise;
      expect(deleted).toEqual({ next: null, previous: second });
      expect(watcher.current()).toBeNull();

      // stop(): closes the handle, is idempotent, prevents further events
      // even if the captured listener is invoked again.
      await watcher.stop();
      expect(fake.closed).toBe(true);
      await watcher.stop();

      await writeFile(path, validConfigJson(["example-c"]), "utf8");
      fake.trigger();
      // Give the debounce window a chance to (not) fire.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(changes).toHaveLength(2);
      expect(errors).toHaveLength(1);
    } finally {
      await watcher.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a missing file at start is null, and creating it fires onChange", async () => {
    const dir = await tempDir();
    const path = join(dir, "magpie.json");
    const fake = createFakeWatch();
    const watcher = createMagpieWatcher({
      path,
      debounceMs: 5,
      watchFn: fake.watchFn,
    });

    try {
      expect(await watcher.start()).toBeNull();
      expect(watcher.current()).toBeNull();

      const created = new Promise<Change>((resolve) => {
        watcher.onChange((next, previous) => resolve({ next, previous }));
      });
      await writeFile(path, validConfigJson(["example-a"]), "utf8");
      fake.trigger();

      const change = await created;
      expect(change.previous).toBeNull();
      expect(change.next).toEqual({
        baseUrl: "http://127.0.0.1:3425/v1",
        apiKey: "magpie-anon",
        models: [{ id: "example-a" }],
      });
    } finally {
      await watcher.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("unsubscribing a handler stops its notifications", async () => {
    const dir = await tempDir();
    const path = join(dir, "magpie.json");
    const fake = createFakeWatch();
    const watcher = createMagpieWatcher({
      path,
      debounceMs: 5,
      watchFn: fake.watchFn,
    });

    try {
      await writeFile(path, validConfigJson(["example-a"]), "utf8");
      await watcher.start();

      let calls = 0;
      const unsubscribe = watcher.onChange(() => {
        calls += 1;
      });
      unsubscribe();

      const seen = new Promise<Change>((resolve) => {
        watcher.onChange((next, previous) => resolve({ next, previous }));
      });
      await writeFile(path, validConfigJson(["example-b"]), "utf8");
      fake.trigger();
      await seen;
      expect(calls).toBe(0);
    } finally {
      await watcher.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("with XDG set but absent, the ~/.config fallback is loaded and both candidates are watched", async () => {
    const dir = await tempDir();
    try {
      const home = join(dir, "home");
      const xdg = join(dir, "xdg");
      const xdgPath = join(xdg, "anon", "magpie.json");
      const fallbackPath = join(home, ".config", "anon", "magpie.json");
      await mkdir(join(home, ".config", "anon"), { recursive: true });
      await writeFile(fallbackPath, validConfigJson(["example-a"]), "utf8");

      const listeners = new Map<string, () => void>();
      const closed: string[] = [];
      const watcher = createMagpieWatcher({
        env: { XDG_CONFIG_HOME: xdg },
        home,
        debounceMs: 5,
        watchFn: (watchedPath, cb) => {
          listeners.set(watchedPath, cb);
          return {
            close: () => {
              closed.push(watchedPath);
            },
          };
        },
      });

      const initial = await watcher.start();
      expect(initial?.models).toEqual([{ id: "example-a" }]);
      expect([...listeners.keys()]).toEqual([xdgPath, fallbackPath]);

      const changed = new Promise<Change>((resolve) => {
        watcher.onChange((next, previous) => resolve({ next, previous }));
      });
      await writeFile(fallbackPath, validConfigJson(["example-b"]), "utf8");
      listeners.get(fallbackPath)?.();
      const change = await changed;
      expect(change.next?.models).toEqual([{ id: "example-b" }]);

      await watcher.stop();
      expect(closed).toEqual([xdgPath, fallbackPath]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
