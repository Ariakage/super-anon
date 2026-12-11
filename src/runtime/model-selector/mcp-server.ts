import type { ModelEntry } from "../model-registry/index.ts";
import type { JsonRpcId, McpTransport, ToolDefinition } from "../tools/index.ts";
import { isPlainObject } from "../tools/schema.ts";
import { rankModels } from "./ranking.ts";
import type { RankingFilters, RankingResult } from "./types.ts";

/**
 * Hand-rolled JSON-RPC MCP *server* for model ranking (V1-08, 0004),
 * the counterpart of the `McpClient` in `../tools`: it speaks over
 * the same {@link McpTransport} interface, answers `initialize`,
 * `tools/list`, `tools/call`, and `ping`, and returns the ranking as
 * JSON text content. Candidates come from the injected
 * `getCandidates`, so the server stays transport- and source-free.
 */

/** The single tool this server exposes. */
export const MODEL_SELECTOR_TOOL: ToolDefinition = {
  name: "rank_models",
  description:
    "Rank reachable models for a task type by local benchmark scores, with optional cost and latency filters.",
  inputSchema: {
    type: "object",
    properties: {
      taskType: { type: "string" },
      maxInputUsdPerMillionTokens: { type: "number" },
      maxOutputUsdPerMillionTokens: { type: "number" },
      maxPerRequestUsd: { type: "number" },
      maxTimeToFirstTokenMs: { type: "number" },
    },
    additionalProperties: false,
  },
};

/** Dependencies for {@link createModelSelectorMcpServer}. */
export interface ModelSelectorMcpServerDeps {
  getCandidates: () =>
    | Promise<readonly ModelEntry[]>
    | readonly ModelEntry[];
}

/** A model-selector MCP server: attach it to a transport to serve. */
export interface ModelSelectorMcpServer {
  attach(transport: McpTransport): () => void;
}

/** The ranking function bound to a server's candidate source. */
export type ModelSelectorRankingFn = (
  taskType: string,
  filters?: RankingFilters,
) => Promise<RankingResult>;

/**
 * Bind the ranking function to `deps.getCandidates`: each call
 * fetches the current candidates and ranks them deterministically.
 * This is the function the MCP server's `rank_models` tool invokes.
 */
export function createModelSelectorRanking(
  deps: ModelSelectorMcpServerDeps,
): ModelSelectorRankingFn {
  return async (taskType, filters) => {
    const candidates = await deps.getCandidates();
    return rankModels(candidates, taskType, {
      ...(filters !== undefined ? { filters } : {}),
    });
  };
}

const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

const FILTER_KEYS = [
  "maxInputUsdPerMillionTokens",
  "maxOutputUsdPerMillionTokens",
  "maxPerRequestUsd",
  "maxTimeToFirstTokenMs",
] as const;

type FilterKey = (typeof FILTER_KEYS)[number];

type ToolCallParse =
  | { ok: true; taskType: string; filters: RankingFilters }
  | { ok: false; message: string };

function readFilter(
  source: Readonly<Record<string, unknown>>,
  key: FilterKey,
  filters: RankingFilters,
): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(source, key)) {
    return undefined;
  }
  const value: unknown = source[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return `invalid arguments: ${key} must be a finite number >= 0`;
  }
  filters[key] = value;
  return undefined;
}

/**
 * Validate `tools/call` params for `rank_models`. Filter fields are
 * accepted flat (as the input schema declares) and nested under a
 * `filters` object; flat fields win when both are present.
 */
function parseToolCall(params: unknown): ToolCallParse {
  if (!isPlainObject(params)) {
    return {
      ok: false,
      message: "invalid params: expected an object with name and arguments",
    };
  }
  if (params["name"] !== "rank_models") {
    return { ok: false, message: "unknown tool" };
  }
  const rawArguments: unknown = params["arguments"];
  let args: Readonly<Record<string, unknown>> = {};
  if (rawArguments !== undefined) {
    if (!isPlainObject(rawArguments)) {
      return { ok: false, message: "invalid arguments: expected an object" };
    }
    args = rawArguments;
  }

  let taskType = "general";
  if (Object.prototype.hasOwnProperty.call(args, "taskType")) {
    const rawTaskType: unknown = args["taskType"];
    if (rawTaskType !== undefined) {
      if (typeof rawTaskType !== "string") {
        return {
          ok: false,
          message: "invalid arguments: taskType must be a string",
        };
      }
      taskType = rawTaskType;
    }
  }

  const filters: RankingFilters = {};
  const nested: unknown = args["filters"];
  if (nested !== undefined) {
    if (!isPlainObject(nested)) {
      return { ok: false, message: "invalid arguments: filters must be an object" };
    }
    for (const key of FILTER_KEYS) {
      const error = readFilter(nested, key, filters);
      if (error !== undefined) {
        return { ok: false, message: error };
      }
    }
  }
  for (const key of FILTER_KEYS) {
    const error = readFilter(args, key, filters);
    if (error !== undefined) {
      return { ok: false, message: error };
    }
  }
  return { ok: true, taskType, filters };
}

type DispatchOutcome =
  | { kind: "result"; result: unknown }
  | { kind: "error"; code: number; message: string }
  | { kind: "ignore" };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function callRankModels(
  deps: ModelSelectorMcpServerDeps,
  params: unknown,
): Promise<DispatchOutcome> {
  const parsed = parseToolCall(params);
  if (!parsed.ok) {
    return { kind: "error", code: INVALID_PARAMS, message: parsed.message };
  }
  let result: RankingResult;
  try {
    result = await createModelSelectorRanking(deps)(parsed.taskType, parsed.filters);
  } catch (error) {
    return { kind: "error", code: INTERNAL_ERROR, message: errorText(error) };
  }
  return {
    kind: "result",
    result: {
      content: [{ type: "text", text: JSON.stringify(result) }],
    },
  };
}

async function dispatch(
  deps: ModelSelectorMcpServerDeps,
  method: string,
  params: unknown,
): Promise<DispatchOutcome> {
  switch (method) {
    case "initialize": {
      const requested = isPlainObject(params) ? params["protocolVersion"] : undefined;
      return {
        kind: "result",
        result: {
          protocolVersion:
            typeof requested === "string" && requested !== ""
              ? requested
              : DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "model-selector", version: "0.0.0" },
        },
      };
    }
    case "tools/list":
      return { kind: "result", result: { tools: [MODEL_SELECTOR_TOOL] } };
    case "tools/call":
      return callRankModels(deps, params);
    case "ping":
      return { kind: "result", result: {} };
    default:
      return {
        kind: "error",
        code: METHOD_NOT_FOUND,
        message: `method not found: ${method}`,
      };
  }
}

async function handleMessage(
  deps: ModelSelectorMcpServerDeps,
  transport: McpTransport,
  message: unknown,
): Promise<void> {
  if (!isPlainObject(message)) {
    return;
  }
  const method: unknown = message["method"];
  if (typeof method !== "string") {
    return;
  }
  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return;
  }
  const id: unknown = message["id"];
  if (typeof id !== "string" && typeof id !== "number") {
    // A notification: never answered.
    return;
  }
  const requestId: JsonRpcId = id;
  let reply: unknown;
  try {
    const outcome = await dispatch(deps, method, message["params"]);
    if (outcome.kind === "ignore") {
      return;
    }
    reply =
      outcome.kind === "result"
        ? { jsonrpc: "2.0", id: requestId, result: outcome.result }
        : {
            jsonrpc: "2.0",
            id: requestId,
            error: { code: outcome.code, message: outcome.message },
          };
  } catch (error) {
    reply = {
      jsonrpc: "2.0",
      id: requestId,
      error: { code: INTERNAL_ERROR, message: errorText(error) },
    };
  }
  try {
    await transport.send(reply);
  } catch {
    // The transport is gone; there is nobody left to answer.
  }
}

/**
 * Create a model-selector MCP server bound to `deps.getCandidates`.
 * `attach(transport)` subscribes to the transport and returns the
 * detach function (unsubscribe) for it.
 */
export function createModelSelectorMcpServer(
  deps: ModelSelectorMcpServerDeps,
): ModelSelectorMcpServer {
  return {
    attach(transport: McpTransport): () => void {
      return transport.onMessage((message) => {
        void handleMessage(deps, transport, message);
      });
    },
  };
}
