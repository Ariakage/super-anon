import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProviderConfigError,
  listReachableModels,
  loadProviderConfig,
  parseProviderConfig,
  providerConfigPath,
  providerConfigToModelEndpoints,
} from "../src/runtime/provider-config/index.ts";
import type { ProviderConfig } from "../src/runtime/provider-config/index.ts";

const SENTINEL_SECRET = "sentinel-secret-do-not-echo-9f27c1";

function parseError(input: unknown): ProviderConfigError {
  try {
    parseProviderConfig(input);
  } catch (error) {
    if (error instanceof ProviderConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected parseProviderConfig to throw");
}

function validEndpoint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    baseUrl: "https://example.invalid/v1",
    apiKey: "test-key",
    protocol: "openai-chat",
    models: ["example-model"],
    ...overrides,
  };
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "anon-provider-config-"));
}

describe("parseProviderConfig", () => {
  test("accepts a valid config and rebuilds it field-by-field", () => {
    const config = parseProviderConfig({
      endpoints: [
        {
          name: "primary",
          baseUrl: "https://example.invalid/v1",
          apiKey: "test-key-1",
          protocol: "openai-chat",
          models: ["model-a", "model-b"],
        },
        {
          baseUrl: "https://other.example.invalid",
          apiKey: "test-key-2",
          protocol: "anthropic-messages",
          models: ["model-c"],
        },
      ],
    });

    expect(config).toEqual({
      endpoints: [
        {
          name: "primary",
          baseUrl: "https://example.invalid/v1",
          apiKey: "test-key-1",
          protocol: "openai-chat",
          models: ["model-a", "model-b"],
        },
        {
          baseUrl: "https://other.example.invalid",
          apiKey: "test-key-2",
          protocol: "anthropic-messages",
          models: ["model-c"],
        },
      ],
    });
  });

  test("accepts an empty endpoints array", () => {
    expect(parseProviderConfig({ endpoints: [] })).toEqual({ endpoints: [] });
  });

  test("conversion helpers preserve config order", () => {
    const config: ProviderConfig = parseProviderConfig({
      endpoints: [
        {
          name: "primary",
          baseUrl: "https://example.invalid/v1",
          apiKey: "test-key-1",
          protocol: "openai-chat",
          models: ["model-a", "model-b"],
        },
        {
          baseUrl: "https://other.example.invalid",
          apiKey: "test-key-2",
          protocol: "gemini",
          models: ["model-c"],
        },
      ],
    });

    expect(providerConfigToModelEndpoints(config)).toEqual([
      {
        baseUrl: "https://example.invalid/v1",
        apiKey: "test-key-1",
        protocol: "openai-chat",
      },
      {
        baseUrl: "https://other.example.invalid",
        apiKey: "test-key-2",
        protocol: "gemini",
      },
    ]);

    expect(listReachableModels(config)).toEqual([
      {
        model: "model-a",
        endpoint: {
          baseUrl: "https://example.invalid/v1",
          apiKey: "test-key-1",
          protocol: "openai-chat",
        },
        endpointName: "primary",
      },
      {
        model: "model-b",
        endpoint: {
          baseUrl: "https://example.invalid/v1",
          apiKey: "test-key-1",
          protocol: "openai-chat",
        },
        endpointName: "primary",
      },
      {
        model: "model-c",
        endpoint: {
          baseUrl: "https://other.example.invalid",
          apiKey: "test-key-2",
          protocol: "gemini",
        },
      },
    ]);
  });

  test("rejects duplicate endpoint names", () => {
    const error = parseError({
      endpoints: [
        validEndpoint({ name: "primary" }),
        validEndpoint({ name: "primary" }),
      ],
    });

    expect(error.issues.join("\n")).toContain("duplicates");
    expect(error.issues.join("\n")).toContain('"primary"');
  });

  test("allows missing endpoint names alongside named endpoints", () => {
    const config = parseProviderConfig({
      endpoints: [
        validEndpoint({ name: "primary" }),
        validEndpoint({}),
        validEndpoint({}),
      ],
    });

    expect(config.endpoints).toHaveLength(3);
    expect(config.endpoints[0]?.name).toBe("primary");
    expect(config.endpoints[1]?.name).toBeUndefined();
    expect(config.endpoints[2]?.name).toBeUndefined();
  });

  test("rejects duplicate models within an endpoint", () => {
    const error = parseError({
      endpoints: [validEndpoint({ models: ["model-a", "model-a"] })],
    });

    expect(error.issues.join("\n")).toContain("duplicates");
    expect(error.issues.join("\n")).toContain('"model-a"');
  });

  test("rejects a bad protocol", () => {
    const error = parseError({
      endpoints: [validEndpoint({ protocol: "carrier-pigeon" })],
    });

    expect(error.issues.join("\n")).toContain("endpoints[0].protocol");
  });

  test("rejects an unparseable baseUrl", () => {
    const error = parseError({
      endpoints: [validEndpoint({ baseUrl: "not a url" })],
    });

    expect(error.issues.join("\n")).toContain("endpoints[0].baseUrl");
  });

  test("rejects a non-http(s) baseUrl", () => {
    const error = parseError({
      endpoints: [validEndpoint({ baseUrl: "ftp://example.invalid/files" })],
    });

    expect(error.issues.join("\n")).toContain("endpoints[0].baseUrl");
  });

  test("rejects an empty apiKey", () => {
    const error = parseError({
      endpoints: [validEndpoint({ apiKey: "" })],
    });

    expect(error.issues.join("\n")).toContain("endpoints[0].apiKey");
  });

  test("error text never contains an apiKey value", () => {
    const error = parseError({
      endpoints: [
        validEndpoint({
          apiKey: SENTINEL_SECRET,
          protocol: "bogus-protocol",
          models: [],
        }),
      ],
    });

    expect(error.issues.join("\n")).toContain("endpoints[0].protocol");
    expect(error.issues.join("\n")).not.toContain(SENTINEL_SECRET);
    expect(error.message).not.toContain(SENTINEL_SECRET);
  });

  test("collects multiple issues in a single throw", () => {
    const error = parseError({
      extra: true,
      endpoints: [
        validEndpoint({ name: "  ", unknownField: 1 }),
        validEndpoint({ protocol: "nope" }),
      ],
    });

    expect(error).toBeInstanceOf(ProviderConfigError);
    const joined = error.issues.join("\n");
    expect(joined).toContain('root has unknown key "extra"');
    expect(joined).toContain("endpoints[0] has unknown key");
    expect(joined).toContain("endpoints[0].name must be a non-empty string");
    expect(joined).toContain("endpoints[1].protocol");
  });

  test("rejects a non-object root and a missing endpoints array", () => {
    expect(parseError(null).issues.join("\n")).toContain(
      "root must be a plain object",
    );
    expect(parseError({}).issues.join("\n")).toContain(
      "root.endpoints is required",
    );
  });
});

describe("providerConfigPath", () => {
  test("XDG_CONFIG_HOME takes precedence over ~/.config", () => {
    expect(
      providerConfigPath({ XDG_CONFIG_HOME: "/tmp/xdg-config" }, "/home/user"),
    ).toBe(join("/tmp/xdg-config", "anon", "endpoints.json"));
  });

  test("falls back to ~/.config when XDG_CONFIG_HOME is unset or empty", () => {
    const expected = join("/home/user", ".config", "anon", "endpoints.json");
    expect(providerConfigPath({}, "/home/user")).toBe(expected);
    expect(providerConfigPath({ XDG_CONFIG_HOME: "" }, "/home/user")).toBe(
      expected,
    );
    expect(providerConfigPath({ XDG_CONFIG_HOME: "   " }, "/home/user")).toBe(
      expected,
    );
  });
});

describe("loadProviderConfig", () => {
  test("a missing file yields an empty config", async () => {
    const dir = await tempDir();
    try {
      const config = await loadProviderConfig({
        path: join(dir, "endpoints.json"),
      });
      expect(config).toEqual({ endpoints: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("loads and validates a config file from disk", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "endpoints.json");
      await writeFile(
        path,
        JSON.stringify({ endpoints: [validEndpoint({ name: "on-disk" })] }),
        "utf8",
      );

      const config = await loadProviderConfig({ path });

      expect(config.endpoints).toHaveLength(1);
      expect(config.endpoints[0]?.name).toBe("on-disk");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("invalid JSON throws a ProviderConfigError naming the path", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "endpoints.json");
      await writeFile(path, "{ not json", "utf8");

      let caught: unknown;
      try {
        await loadProviderConfig({ path });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ProviderConfigError);
      if (caught instanceof ProviderConfigError) {
        expect(caught.issues.join("\n")).toContain(path);
        expect(caught.issues.join("\n")).toContain("invalid JSON");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("schema-invalid content propagates the parse issues without echoing the apiKey", async () => {
    const dir = await tempDir();
    try {
      const path = join(dir, "endpoints.json");
      await writeFile(
        path,
        JSON.stringify({
          endpoints: [validEndpoint({ apiKey: SENTINEL_SECRET, models: [] })],
        }),
        "utf8",
      );

      let caught: unknown;
      try {
        await loadProviderConfig({ path });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ProviderConfigError);
      if (caught instanceof ProviderConfigError) {
        expect(caught.issues.join("\n")).toContain("endpoints[0].models");
        expect(caught.issues.join("\n")).not.toContain(SENTINEL_SECRET);
        expect(caught.message).not.toContain(SENTINEL_SECRET);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
