import { describe, expect, test } from "bun:test";
import type { ModelEntry } from "../src/runtime/model-registry/index.ts";
import {
  MODEL_SELECTOR_TOOL,
  createModelSelectorMcpServer,
} from "../src/runtime/model-selector/index.ts";
import {
  McpClient,
  McpError,
  isPlainObject,
  type McpTransport,
} from "../src/runtime/tools/index.ts";

const CANDIDATES: readonly ModelEntry[] = [
  {
    id: "alpha",
    benchmarks: { coding: 80, math: 40 },
    cost: { inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 4 },
    latency: { timeToFirstTokenMs: 120 },
  },
  {
    id: "beta",
    benchmarks: { coding: 95, math: 60 },
    cost: { inputUsdPerMillionTokens: 12, outputUsdPerMillionTokens: 3 },
    latency: { timeToFirstTokenMs: 60 },
  },
];

interface PairedTransports {
  clientTransport: McpTransport;
  serverTransport: McpTransport;
  /** Every message delivered to the client end, in order. */
  toClient: unknown[];
  /** Every message delivered to the server end, in order. */
  toServer: unknown[];
}

/** An in-memory transport pair wired client-to-server, written for this test. */
function createPairedTransports(): PairedTransports {
  const clientHandlers = new Set<(message: unknown) => void>();
  const serverHandlers = new Set<(message: unknown) => void>();
  const toClient: unknown[] = [];
  const toServer: unknown[] = [];
  const deliver = (
    handlers: ReadonlySet<(message: unknown) => void>,
    message: unknown,
  ): void => {
    queueMicrotask(() => {
      for (const handler of [...handlers]) {
        handler(message);
      }
    });
  };
  const clientTransport: McpTransport = {
    send(message: unknown): void {
      toServer.push(message);
      deliver(serverHandlers, message);
    },
    onMessage(handler: (message: unknown) => void): () => void {
      clientHandlers.add(handler);
      return () => {
        clientHandlers.delete(handler);
      };
    },
    close(): void {
      clientHandlers.clear();
    },
  };
  const serverTransport: McpTransport = {
    send(message: unknown): void {
      toClient.push(message);
      deliver(clientHandlers, message);
    },
    onMessage(handler: (message: unknown) => void): () => void {
      serverHandlers.add(handler);
      return () => {
        serverHandlers.delete(handler);
      };
    },
    close(): void {
      serverHandlers.clear();
    },
  };
  return { clientTransport, serverTransport, toClient, toServer };
}

interface Session {
  pair: PairedTransports;
  client: McpClient;
  detachServer: () => void;
  close: () => Promise<void>;
}

function createSession(
  candidates: readonly ModelEntry[],
  clientOptions?: { protocolVersion?: string },
): Session {
  const pair = createPairedTransports();
  const server = createModelSelectorMcpServer({ getCandidates: () => candidates });
  const detachServer = server.attach(pair.serverTransport);
  const client = new McpClient(pair.clientTransport, clientOptions);
  return {
    pair,
    client,
    detachServer,
    close: async () => {
      detachServer();
      await client.close();
    },
  };
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

function tick(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 10);
  });
}

/** Send a raw request on the client transport and await the raw response by id. */
async function rawRequest(
  transport: McpTransport,
  message: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  const id = message["id"];
  const response = new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`no response for id ${String(id)}`));
    }, 1000);
    const unsubscribe = transport.onMessage((incoming) => {
      if (isPlainObject(incoming) && incoming["id"] === id) {
        clearTimeout(timer);
        unsubscribe();
        resolve(incoming);
      }
    });
  });
  await transport.send(message);
  return response;
}

function textOfFirstContent(content: unknown): string {
  if (!Array.isArray(content) || content.length !== 1) {
    throw new Error(`expected exactly one content item, got ${JSON.stringify(content)}`);
  }
  const first: unknown = content[0];
  if (!isPlainObject(first) || typeof first["text"] !== "string") {
    throw new Error(`expected a text content item, got ${JSON.stringify(content)}`);
  }
  return first["text"];
}

function rankingEntryAt(parsed: unknown, index: number): Record<string, unknown> {
  if (!isPlainObject(parsed)) {
    throw new Error("ranking result is not an object");
  }
  const rankings: unknown = parsed["rankings"];
  if (!Array.isArray(rankings)) {
    throw new Error("ranking result has no rankings array");
  }
  const entry: unknown = rankings[index];
  if (!isPlainObject(entry)) {
    throw new Error(`rankings[${index}] is not an object`);
  }
  return entry;
}

describe("model-selector MCP server", () => {
  test("initialize handshake echoes the protocol version and identifies the server", async () => {
    const session = createSession(CANDIDATES);
    try {
      const result = await session.client.initialize();
      expect(result.protocolVersion).toBe("2025-03-26");
      expect(result.serverInfo?.["name"]).toBe("model-selector");
      expect(result.serverInfo?.["version"]).toBe("0.0.0");
    } finally {
      await session.close();
    }
  });

  test("initialize honors a custom client protocol version", async () => {
    const session = createSession(CANDIDATES, { protocolVersion: "2024-11-05" });
    try {
      const result = await session.client.initialize();
      expect(result.protocolVersion).toBe("2024-11-05");
    } finally {
      await session.close();
    }
  });

  test("tools/list contains rank_models with its input schema", async () => {
    const session = createSession(CANDIDATES);
    try {
      await session.client.initialize();
      const tools = await session.client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["rank_models"]);
      const tool = tools[0];
      if (tool === undefined) {
        throw new Error("expected one tool");
      }
      expect(tool.description).toBe(MODEL_SELECTOR_TOOL.description);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual([
        "maxInputUsdPerMillionTokens",
        "maxOutputUsdPerMillionTokens",
        "maxPerRequestUsd",
        "maxTimeToFirstTokenMs",
        "taskType",
      ]);
      expect(tool.inputSchema.properties?.["taskType"]?.type).toBe("string");
      expect(
        tool.inputSchema.properties?.["maxInputUsdPerMillionTokens"]?.type,
      ).toBe("number");
    } finally {
      await session.close();
    }
  });

  test("tools/call returns parseable ranking JSON as text content, with flat filters", async () => {
    const session = createSession(CANDIDATES);
    try {
      await session.client.initialize();
      const content = await session.client.callTool("rank_models", {
        taskType: "coding",
        maxInputUsdPerMillionTokens: 5,
      });
      const text = textOfFirstContent(content);
      const parsed: unknown = JSON.parse(text);
      expect(rankingEntryAt(parsed, 0)["modelId"]).toBe("alpha");
      if (!isPlainObject(parsed)) {
        throw new Error("ranking result is not an object");
      }
      expect(parsed["taskType"]).toBe("coding");
      expect(parsed["weights"]).toEqual({
        coding: 0.4,
        "swe-bench": 0.4,
        reasoning: 0.2,
      });
      expect(parsed["filteredOut"]).toEqual([
        {
          modelId: "beta",
          reasons: ["inputUsdPerMillionTokens 12 exceeds max 5"],
        },
      ]);
    } finally {
      await session.close();
    }
  });

  test("tools/call defaults taskType to general and accepts a nested filters object", async () => {
    const session = createSession(CANDIDATES);
    try {
      await session.client.initialize();
      const content = await session.client.callTool("rank_models", {
        filters: { maxInputUsdPerMillionTokens: 5 },
      });
      const parsed: unknown = JSON.parse(textOfFirstContent(content));
      if (!isPlainObject(parsed)) {
        throw new Error("ranking result is not an object");
      }
      expect(parsed["taskType"]).toBe("general");
      // beta (input 12) is filtered by the nested filters object; only
      // alpha remains, so the general union comes from alpha alone:
      // coding 80 and math 40 average to 60.
      expect(rankingEntryAt(parsed, 0)["modelId"]).toBe("alpha");
      expect(rankingEntryAt(parsed, 0)["score"]).toBe(60);
      expect(parsed["weights"]).toEqual({ coding: 1, math: 1 });
    } finally {
      await session.close();
    }
  });

  test("bound ranking function ranks through the injected candidates", async () => {
    const session = createSession(CANDIDATES);
    try {
      await session.client.initialize();
      const content = await session.client.callTool("rank_models", {
        taskType: "math",
      });
      const parsed: unknown = JSON.parse(textOfFirstContent(content));
      // math weights: beta 0.6*60=36, alpha 0.6*40=24 (reasoning absent).
      expect(rankingEntryAt(parsed, 0)["modelId"]).toBe("beta");
      expect(rankingEntryAt(parsed, 0)["score"]).toBeCloseTo(60, 10);
    } finally {
      await session.close();
    }
  });

  test("unknown tool is a -32602 McpError", async () => {
    const session = createSession(CANDIDATES);
    try {
      await session.client.initialize();
      const error = await captureError(session.client.callTool("nope", {}));
      expect(error).toBeInstanceOf(McpError);
      if (error instanceof McpError) {
        expect(error.code).toBe(-32602);
        expect(error.message).toBe("unknown tool");
      }
    } finally {
      await session.close();
    }
  });

  test("a non-string taskType argument is a -32602 McpError", async () => {
    const session = createSession(CANDIDATES);
    try {
      await session.client.initialize();
      const error = await captureError(
        session.client.callTool("rank_models", { taskType: 42 }),
      );
      expect(error).toBeInstanceOf(McpError);
      if (error instanceof McpError) {
        expect(error.code).toBe(-32602);
        expect(error.message).toMatch(/taskType/);
      }
    } finally {
      await session.close();
    }
  });

  test("a negative filter argument is a -32602 McpError", async () => {
    const session = createSession(CANDIDATES);
    try {
      await session.client.initialize();
      const error = await captureError(
        session.client.callTool("rank_models", {
          maxInputUsdPerMillionTokens: -1,
        }),
      );
      expect(error).toBeInstanceOf(McpError);
      if (error instanceof McpError) {
        expect(error.code).toBe(-32602);
        expect(error.message).toMatch(/maxInputUsdPerMillionTokens/);
      }
    } finally {
      await session.close();
    }
  });

  test("unknown method over the raw transport gets a -32601 response", async () => {
    const session = createSession(CANDIDATES);
    try {
      const response = await rawRequest(session.pair.clientTransport, {
        jsonrpc: "2.0",
        id: 99,
        method: "bogus/method",
        params: {},
      });
      if (!isPlainObject(response) || !isPlainObject(response["error"])) {
        throw new Error(`unexpected response ${JSON.stringify(response)}`);
      }
      expect(response["error"]["code"]).toBe(-32601);
    } finally {
      await session.close();
    }
  });

  test("ping answers with an empty result over the raw transport", async () => {
    const session = createSession(CANDIDATES);
    try {
      const response = await rawRequest(session.pair.clientTransport, {
        jsonrpc: "2.0",
        id: "ping-1",
        method: "ping",
      });
      if (!isPlainObject(response)) {
        throw new Error(`unexpected response ${JSON.stringify(response)}`);
      }
      expect(response["result"]).toEqual({});
    } finally {
      await session.close();
    }
  });

  test("notifications and malformed messages produce no response", async () => {
    const session = createSession(CANDIDATES);
    try {
      await session.client.initialize();
      const before = session.pair.toClient.length;
      await session.pair.clientTransport.send({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      await session.pair.clientTransport.send({
        jsonrpc: "2.0",
        method: "notifications/whatever",
        params: {},
      });
      await session.pair.clientTransport.send("not an object");
      await session.pair.clientTransport.send(42);
      await session.pair.clientTransport.send({ jsonrpc: "2.0", id: 77 });
      await session.pair.clientTransport.send({
        jsonrpc: "2.0",
        id: 78,
        result: { stray: true },
      });
      await tick();
      await tick();
      expect(session.pair.toClient.length).toBe(before);
    } finally {
      await session.close();
    }
  });

  test("detach unsubscribes the server from the transport", async () => {
    const session = createSession(CANDIDATES);
    try {
      await session.client.initialize();
      session.detachServer();
      const before = session.pair.toClient.length;
      await session.pair.clientTransport.send({
        jsonrpc: "2.0",
        id: 55,
        method: "ping",
      });
      await tick();
      await tick();
      expect(session.pair.toClient.length).toBe(before);
    } finally {
      await session.close();
    }
  });
});
