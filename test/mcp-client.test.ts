import { describe, expect, test } from "bun:test";
import {
  McpClient,
  McpError,
  ToolRegistry,
  ToolRegistryError,
  createLoopbackMcpTransport,
  isPlainObject,
  registerMcpTools,
  type McpTool,
} from "../src/runtime/tools/index.ts";

const SEARCH_TOOL: McpTool = {
  name: "search",
  description: "Search the web",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
};

interface RecordedCall {
  method: string;
  params: unknown;
}

interface FakeServer {
  handler: (method: string, params: unknown) => unknown;
  calls: RecordedCall[];
}

function createFakeServer(options?: { toolsList?: unknown }): FakeServer {
  const calls: RecordedCall[] = [];
  const handler = (method: string, params: unknown): unknown => {
    calls.push({ method, params });
    const paramsRecord = isPlainObject(params) ? params : {};
    switch (method) {
      case "initialize":
        return {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "fake-mcp", version: "1.0.0" },
        };
      case "tools/list":
        return options?.toolsList ?? { tools: [SEARCH_TOOL] };
      case "tools/call": {
        const name = typeof paramsRecord.name === "string" ? paramsRecord.name : "";
        const args = isPlainObject(paramsRecord.arguments) ? paramsRecord.arguments : {};
        if (name === "hang") {
          return new Promise<never>(() => {});
        }
        if (name === "fail") {
          throw { code: -32042, message: "search exploded" };
        }
        if (name === "raw") {
          return { value: 1 };
        }
        return {
          content: [{ type: "text", text: `results for ${String(args.query)}` }],
          isError: false,
        };
      }
      default:
        return undefined;
    }
  };
  return { handler, calls };
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

describe("McpClient over the loopback transport", () => {
  test("initialize sends protocolVersion and clientInfo, then the initialized notification", async () => {
    const server = createFakeServer();
    const { clientTransport, serverTransport, notifications } =
      createLoopbackMcpTransport(server.handler);
    const observedByServer: unknown[] = [];
    serverTransport.onMessage((message) => {
      observedByServer.push(message);
    });
    const client = new McpClient(clientTransport);
    try {
      const result = await client.initialize();
      expect(result.protocolVersion).toBe("2025-03-26");
      expect(result.serverInfo?.name).toBe("fake-mcp");

      const initializeCall = server.calls.find((c) => c.method === "initialize");
      expect(initializeCall).toBeDefined();
      if (initializeCall !== undefined && isPlainObject(initializeCall.params)) {
        expect(initializeCall.params.protocolVersion).toBe("2025-03-26");
        expect(initializeCall.params.capabilities).toEqual({});
        expect(initializeCall.params.clientInfo).toEqual({
          name: "anon",
          version: "0.0.0",
        });
      }

      expect(
        notifications.some(
          (n) => isPlainObject(n) && n.method === "notifications/initialized",
        ),
      ).toBe(true);
      expect(
        observedByServer.some(
          (m) => isPlainObject(m) && m.method === "notifications/initialized",
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  test("listTools parses valid tools", async () => {
    const server = createFakeServer();
    const { clientTransport } = createLoopbackMcpTransport(server.handler);
    const client = new McpClient(clientTransport);
    try {
      await client.initialize();
      const tools = await client.listTools();
      expect(tools).toEqual([SEARCH_TOOL]);
    } finally {
      await client.close();
    }
  });

  test("listTools rejects a malformed entry (missing inputSchema)", async () => {
    const server = createFakeServer({ toolsList: { tools: [{ name: "broken" }] } });
    const { clientTransport } = createLoopbackMcpTransport(server.handler);
    const client = new McpClient(clientTransport);
    try {
      const error = await captureError(client.listTools());
      expect(error).toBeInstanceOf(McpError);
      expect(String(error)).toMatch(/malformed|inputSchema/);
    } finally {
      await client.close();
    }
  });

  test("callTool returns the result content when present, else the whole result", async () => {
    const server = createFakeServer();
    const { clientTransport } = createLoopbackMcpTransport(server.handler);
    const client = new McpClient(clientTransport);
    try {
      await client.initialize();
      await expect(client.callTool("search", { query: "anon" })).resolves.toEqual([
        { type: "text", text: "results for anon" },
      ]);
      await expect(client.callTool("raw", {})).resolves.toEqual({ value: 1 });
    } finally {
      await client.close();
    }
  });

  test("a JSON-RPC error throws McpError carrying the server code and message", async () => {
    const server = createFakeServer();
    const { clientTransport } = createLoopbackMcpTransport(server.handler);
    const client = new McpClient(clientTransport);
    try {
      const error = await captureError(client.callTool("fail", {}));
      expect(error).toBeInstanceOf(McpError);
      if (error instanceof McpError) {
        expect(error.code).toBe(-32042);
        expect(error.message).toBe("search exploded");
      }
    } finally {
      await client.close();
    }
  });

  test("a request that never answers rejects on timeout", async () => {
    const server = createFakeServer();
    const { clientTransport } = createLoopbackMcpTransport(server.handler);
    const client = new McpClient(clientTransport, { timeoutMs: 20 });
    try {
      const error = await captureError(client.callTool("hang", {}));
      expect(error).toBeInstanceOf(McpError);
      expect(String(error)).toMatch(/timed out/);
    } finally {
      await client.close();
    }
  });

  test("caller abort rejects the pending request", async () => {
    const server = createFakeServer();
    const { clientTransport } = createLoopbackMcpTransport(server.handler);
    const client = new McpClient(clientTransport);
    try {
      const controller = new AbortController();
      const captured = captureError(
        client.callTool("hang", {}, { signal: controller.signal }),
      );
      controller.abort();
      const error = await captured;
      expect(error).not.toBeNull();
      expect(String(error instanceof Error ? error.message : error)).toMatch(/abort/i);
    } finally {
      await client.close();
    }
  });

  test("close rejects pending requests and is idempotent", async () => {
    const server = createFakeServer();
    const { clientTransport } = createLoopbackMcpTransport(server.handler);
    const client = new McpClient(clientTransport);
    const captured = captureError(client.callTool("hang", {}));
    await client.close();
    const error = await captured;
    expect(String(error)).toMatch(/closed/);
    await expect(client.close()).resolves.toBeUndefined();
  });
});

describe("registerMcpTools", () => {
  test("bridges MCP tools into a ToolRegistry end-to-end via executeTool", async () => {
    const server = createFakeServer();
    const { clientTransport } = createLoopbackMcpTransport(server.handler);
    const client = new McpClient(clientTransport);
    const registry = new ToolRegistry();
    try {
      await client.initialize();
      const names = await registerMcpTools(registry, client);
      expect(names).toEqual(["search"]);
      expect(registry.has("search")).toBe(true);

      const result = await registry.executeTool({
        id: "call-9",
        name: "search",
        arguments: { query: "mcp" },
      });
      expect(result).toEqual({
        ok: true,
        callId: "call-9",
        name: "search",
        content: [{ type: "text", text: "results for mcp" }],
      });

      // Registry-side schema validation still applies before any MCP call.
      const invalid = await registry.executeTool({ name: "search", arguments: {} });
      expect(invalid.ok).toBe(false);

      // Re-registering surfaces the duplicate-name registry error.
      const error = await captureError(registerMcpTools(registry, client));
      expect(error).toBeInstanceOf(ToolRegistryError);
    } finally {
      await client.close();
    }
  });
});
