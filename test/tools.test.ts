import { describe, expect, test } from "bun:test";
import {
  ToolRegistry,
  ToolRegistryError,
  validateAgainstSchema,
  type ToolDefinition,
} from "../src/runtime/tools/index.ts";

const greetDefinition: ToolDefinition = {
  name: "greet",
  description: "Greets by name",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      count: { type: "integer" },
      mode: { type: "string", enum: ["a", "b"] },
      address: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

function registryWithGreet(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerTool(greetDefinition, (args) => `hello ${String(args.name)}`);
  return registry;
}

describe("ToolRegistry registration", () => {
  test("registerTool, has, get, and listDefinitions", () => {
    const registry = registryWithGreet();
    registry.registerTool(
      { name: "ping", inputSchema: { type: "object" } },
      () => "pong",
    );

    expect(registry.has("greet")).toBe(true);
    expect(registry.has("missing")).toBe(false);
    expect(registry.get("greet")?.name).toBe("greet");
    expect(registry.get("missing")).toBeUndefined();
    expect(registry.listDefinitions().map((d) => d.name)).toEqual(["greet", "ping"]);
  });

  test("duplicate registration throws ToolRegistryError", () => {
    const registry = registryWithGreet();
    expect(() =>
      registry.registerTool(greetDefinition, () => null),
    ).toThrow(ToolRegistryError);
    expect(() =>
      registry.registerTool(greetDefinition, () => null),
    ).toThrow(/greet/);
  });
});

describe("ToolRegistry.executeTool", () => {
  test("runs the handler with validated arguments and echoes the call id", async () => {
    const registry = registryWithGreet();
    const result = await registry.executeTool({
      id: "call-1",
      name: "greet",
      arguments: { name: "Ada", count: 2, address: { city: "Paris" } },
    });
    expect(result).toEqual({
      ok: true,
      callId: "call-1",
      name: "greet",
      content: "hello Ada",
    });
  });

  test("undefined arguments default to {}", async () => {
    const registry = new ToolRegistry();
    let received: unknown;
    registry.registerTool({ name: "noop", inputSchema: { type: "object" } }, (args) => {
      received = args;
      return "done";
    });
    const result = await registry.executeTool({ name: "noop" });
    expect(result.ok).toBe(true);
    expect(received).toEqual({});
  });

  test("the caller's signal is passed to the handler", async () => {
    const registry = new ToolRegistry();
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    registry.registerTool({ name: "probe", inputSchema: { type: "object" } }, (_args, ctx) => {
      seenSignal = ctx.signal;
      return null;
    });
    await registry.executeTool({ name: "probe", arguments: {} }, { signal: controller.signal });
    expect(seenSignal).toBe(controller.signal);
  });

  test("unknown tool returns ok:false instead of throwing", async () => {
    const registry = registryWithGreet();
    await expect(
      registry.executeTool({ name: "nope", arguments: {} }),
    ).resolves.toMatchObject({ ok: false, name: "nope" });
    const result = await registry.executeTool({ name: "nope", arguments: {} });
    if (!result.ok) {
      expect(result.error).toMatch(/unknown tool/i);
      expect(result.error).toContain("nope");
    }
  });

  test("pre-aborted signal returns ok:false mentioning abort and skips the handler", async () => {
    const registry = new ToolRegistry();
    let called = false;
    registry.registerTool({ name: "ping", inputSchema: { type: "object" } }, () => {
      called = true;
      return "pong";
    });
    const controller = new AbortController();
    controller.abort();
    const result = await registry.executeTool(
      { name: "ping", arguments: {} },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/abort/i);
    }
    expect(called).toBe(false);
  });

  test("handler throw is captured as ok:false with its message", async () => {
    const registry = new ToolRegistry();
    registry.registerTool({ name: "boom", inputSchema: { type: "object" } }, () => {
      throw new Error("kaboom");
    });
    const result = await registry.executeTool({ name: "boom", arguments: {} });
    expect(result).toEqual({ ok: false, name: "boom", error: "kaboom" });
  });

  test("non-object arguments return ok:false", async () => {
    const registry = registryWithGreet();
    const result = await registry.executeTool({ name: "greet", arguments: "Ada" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/invalid arguments/i);
    }
  });
});

describe("argument validation through executeTool", () => {
  const cases: ReadonlyArray<{ label: string; args: unknown; message: RegExp }> = [
    { label: "missing required property", args: {}, message: /required/ },
    { label: "wrong type", args: { name: 42 }, message: /\$\.name: expected string/ },
    { label: "non-integer number", args: { name: "Ada", count: 1.5 }, message: /integer/ },
    {
      label: "extra key with additionalProperties:false",
      args: { name: "Ada", extra: true },
      message: /additional property "extra"/,
    },
    {
      label: "nested property wrong type",
      args: { name: "Ada", address: { city: 3 } },
      message: /\$\.address\.city: expected string/,
    },
    {
      label: "nested missing required property",
      args: { name: "Ada", address: {} },
      message: /address\.city.*required/,
    },
    { label: "enum mismatch", args: { name: "Ada", mode: "c" }, message: /not one of/ },
  ];

  for (const { label, args, message } of cases) {
    test(`${label} returns ok:false (not thrown)`, async () => {
      const registry = registryWithGreet();
      await expect(
        registry.executeTool({ name: "greet", arguments: args }),
      ).resolves.toMatchObject({ ok: false, name: "greet" });
      const result = await registry.executeTool({ name: "greet", arguments: args });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(message);
      }
    });
  }
});

describe("validateAgainstSchema", () => {
  test("valid values produce no issues, including items and enum deep-equality", () => {
    expect(
      validateAgainstSchema({ tags: ["a", "b"] }, {
        type: "object",
        properties: {
          tags: { type: "array", items: { type: "string" } },
          pair: { enum: [[1, 2], { k: "v" }] },
        },
      }),
    ).toEqual([]);
    expect(validateAgainstSchema({ pair: { k: "v" } }, { type: "object", properties: { pair: { enum: [{ k: "v" }] } } })).toEqual([]);
  });

  test("array items are validated with indexed paths", () => {
    const issues = validateAgainstSchema(["ok", 7], {
      type: "array",
      items: { type: "string" },
    });
    expect(issues).toEqual(["$[1]: expected string, got number"]);
  });

  test("object type excludes arrays and null", () => {
    expect(validateAgainstSchema([], { type: "object" })).toHaveLength(1);
    expect(validateAgainstSchema(null, { type: "object" })).toHaveLength(1);
    expect(validateAgainstSchema(null, { type: "null" })).toEqual([]);
  });
});
