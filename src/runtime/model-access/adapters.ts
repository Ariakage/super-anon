import { REASONING_EFFORTS } from "../../protocol/index.ts";
import { parseSseData } from "./sse.ts";
import {
  ModelAccessError,
  type ModelEndpoint,
  type ModelEvent,
  type ModelRequest,
  type ModelToolCall,
  type ModelUsage,
} from "./types.ts";

/**
 * One streaming adapter per protocol. All adapters share the signature
 * (endpoint, request, fetchFn, signal) and yield {@link ModelEvent}s.
 * The signal always comes from the HTTP client, which combines the
 * caller's signal with any timeout; adapters pass it to fetch and let
 * abort errors propagate for the client to classify.
 */
export type ModelAdapter = (
  endpoint: ModelEndpoint,
  request: ModelRequest,
  fetchFn: typeof fetch,
  signal: AbortSignal,
) => AsyncIterable<ModelEvent>;

const HTTP_ERROR_EXCERPT_CHARS = 500;

// ---------------------------------------------------------------------------
// Validation and JSON helpers (external responses are untrusted input).
// ---------------------------------------------------------------------------

function invalidRequest(message: string): ModelAccessError {
  return new ModelAccessError("invalid_request", message);
}

function invalidResponse(message: string, cause?: unknown): ModelAccessError {
  return cause !== undefined
    ? new ModelAccessError("invalid_response", message, { cause })
    : new ModelAccessError("invalid_response", message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error) return error.name === "AbortError";
  if (typeof error === "object" && error !== null && "name" in error) {
    const name: unknown = (error as { name?: unknown }).name;
    return name === "AbortError";
  }
  return false;
}

/** Validate the endpoint and request before any fetch; returns the stripped base URL. */
function prepare(endpoint: ModelEndpoint, request: ModelRequest): string {
  const baseUrl: unknown = endpoint.baseUrl;
  if (typeof baseUrl !== "string" || baseUrl.trim() === "") {
    throw invalidRequest("endpoint baseUrl must be a non-empty string");
  }
  const apiKey: unknown = endpoint.apiKey;
  if (typeof apiKey !== "string") {
    throw invalidRequest("endpoint apiKey must be a string");
  }
  const stripped = baseUrl.replace(/\/+$/, "");
  if (stripped === "") {
    throw invalidRequest("endpoint baseUrl must not consist only of slashes");
  }

  const model: unknown = request.model;
  if (typeof model !== "string" || model.trim() === "") {
    throw invalidRequest("request model must be a non-empty string");
  }
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    throw invalidRequest("request messages must contain at least one message");
  }
  for (const message of request.messages) {
    const role: unknown = message.role;
    if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") {
      throw invalidRequest(`request message has unsupported role: ${String(role)}`);
    }
    const content: unknown = message.content;
    if (typeof content !== "string") {
      throw invalidRequest("request message content must be a string");
    }
    if (role === "tool") {
      const toolCallId: unknown = message.toolCallId;
      if (typeof toolCallId !== "string" || toolCallId === "") {
        throw invalidRequest("tool message toolCallId must be a non-empty string");
      }
      const toolName: unknown = message.toolName;
      if (
        toolName !== undefined &&
        (typeof toolName !== "string" || toolName === "")
      ) {
        throw invalidRequest("tool message toolName must be a non-empty string when provided");
      }
    }
    if (role === "assistant" && message.toolCalls !== undefined) {
      const toolCalls: unknown = message.toolCalls;
      if (!Array.isArray(toolCalls)) {
        throw invalidRequest("assistant toolCalls must be an array when provided");
      }
      for (const entry of toolCalls) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          throw invalidRequest("assistant toolCalls entries must be objects");
        }
        const record: Record<string, unknown> = entry;
        const id: unknown = record["id"];
        const name: unknown = record["name"];
        if (typeof id !== "string" || id === "") {
          throw invalidRequest("assistant toolCalls entries must have a non-empty string id");
        }
        if (typeof name !== "string" || name === "") {
          throw invalidRequest("assistant toolCalls entries must have a non-empty string name");
        }
      }
    }
  }
  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) {
      throw invalidRequest("request tools must be an array when provided");
    }
    for (const tool of request.tools) {
      const name: unknown = tool.name;
      if (typeof name !== "string" || name === "") {
        throw invalidRequest("tool name must be a non-empty string");
      }
      const parameters: unknown = tool.parameters;
      if (
        typeof parameters !== "object" ||
        parameters === null ||
        Array.isArray(parameters)
      ) {
        throw invalidRequest(`tool "${name}" parameters must be an object`);
      }
    }
  }
  if (request.maxOutputTokens !== undefined) {
    const value: unknown = request.maxOutputTokens;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw invalidRequest("request maxOutputTokens must be a positive finite number");
    }
  }
  if (request.temperature !== undefined) {
    const value: unknown = request.temperature;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw invalidRequest("request temperature must be a finite number");
    }
  }
  if (request.effort !== undefined) {
    const value: unknown = request.effort;
    if (
      typeof value !== "string" ||
      !(REASONING_EFFORTS as readonly string[]).includes(value)
    ) {
      throw invalidRequest(
        `request effort must be one of: ${REASONING_EFFORTS.join(", ")}`,
      );
    }
  }
  return stripped;
}

/** System texts in order: the request-level system prompt, then system messages. */
function systemTexts(request: ModelRequest): string[] {
  const texts: string[] = [];
  if (request.system !== undefined && request.system.length > 0) {
    texts.push(request.system);
  }
  for (const message of request.messages) {
    if (message.role === "system") {
      texts.push(message.content);
    }
  }
  return texts;
}

function joinedSystem(request: ModelRequest): string | undefined {
  const texts = systemTexts(request);
  return texts.length > 0 ? texts.join("\n\n") : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Serialize tool-call arguments for wire formats that take a JSON string. */
function stringifyToolArguments(args: unknown): string {
  if (typeof args === "string") {
    return args;
  }
  if (args === undefined) {
    return "{}";
  }
  try {
    return JSON.stringify(args) ?? "{}";
  } catch {
    throw invalidRequest("tool call arguments must be JSON-serializable");
  }
}

/** Coerce tool-call arguments to the JSON object Anthropic/Gemini inputs require. */
function toolInputObject(args: unknown): Record<string, unknown> {
  if (isPlainRecord(args)) {
    return args;
  }
  if (args === undefined) {
    return {};
  }
  if (typeof args === "string") {
    try {
      const parsed: unknown = JSON.parse(args);
      if (isPlainRecord(parsed)) {
        return parsed;
      }
      return { value: parsed };
    } catch {
      return { value: args };
    }
  }
  return { value: args };
}

function toolCallItems(
  toolCalls: readonly ModelToolCall[],
): { id: string; name: string; arguments: string }[] {
  return toolCalls.map((call) => ({
    id: call.id,
    name: call.name,
    arguments: stringifyToolArguments(call.arguments),
  }));
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidResponse(`${context}: expected a JSON object`);
  }
  return value as Record<string, unknown>;
}

function fieldRecord(
  record: Record<string, unknown>,
  key: string,
  context: string,
): Record<string, unknown> | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  return asRecord(value, `${context}.${key}`);
}

function fieldArray(
  record: Record<string, unknown>,
  key: string,
  context: string,
): unknown[] | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw invalidResponse(`${context}.${key}: expected an array`);
  }
  return value;
}

function fieldString(
  record: Record<string, unknown>,
  key: string,
  context: string,
): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw invalidResponse(`${context}.${key}: expected a string`);
  }
  return value;
}

function fieldNumber(
  record: Record<string, unknown>,
  key: string,
  context: string,
): number | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalidResponse(`${context}.${key}: expected a number`);
  }
  return value;
}

function requiredNumberField(
  record: Record<string, unknown>,
  key: string,
  context: string,
): number {
  const value = fieldNumber(record, key, context);
  if (value === undefined) {
    throw invalidResponse(`${context}.${key}: missing required number`);
  }
  return value;
}

function parsePayload(payload: string, context: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    throw invalidResponse(`${context}: invalid JSON payload`, error);
  }
  return asRecord(parsed, context);
}

/** Parse streamed tool-call arguments; an empty string means no arguments. */
function parseArguments(text: string, context: string): unknown {
  if (text.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw invalidResponse(`${context}: tool call arguments are not valid JSON`, error);
  }
}

function makeToolCallEvent(
  id: string,
  name: string,
  argumentsText: string,
  context: string,
): ModelEvent {
  if (id === "" || name === "") {
    throw invalidResponse(`${context}: incomplete tool call (missing id or name)`);
  }
  return {
    type: "tool_call",
    call: { id, name, arguments: parseArguments(argumentsText, context) },
  };
}

function extractUsage(
  source: Record<string, unknown> | undefined,
  inputKey: string,
  outputKey: string,
): ModelUsage | undefined {
  if (source === undefined) return undefined;
  const inputTokens = fieldNumber(source, inputKey, "usage");
  const outputTokens = fieldNumber(source, outputKey, "usage");
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  const usage: ModelUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
  return usage;
}

function doneEvent(finishReason: string, usage?: ModelUsage): ModelEvent {
  return usage !== undefined
    ? { type: "done", finishReason, usage }
    : { type: "done", finishReason };
}

/**
 * POST a streaming request body and return the response, mapping failures:
 * non-2xx -> http (with a body excerpt), fetch throw -> network. Abort
 * errors propagate untouched so the client can classify caller-abort vs
 * timeout.
 */
async function fetchSse(
  url: string,
  headers: Readonly<Record<string, string>>,
  body: Readonly<Record<string, unknown>>,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error instanceof ModelAccessError) throw error;
    if (signal.aborted || isAbortError(error)) throw error;
    throw new ModelAccessError(
      "network",
      `network error while requesting model: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  if (typeof response.status !== "number") {
    throw invalidResponse("model response has no numeric status");
  }
  if (response.status < 200 || response.status >= 300) {
    let excerpt = "";
    try {
      excerpt = (await response.text()).slice(0, HTTP_ERROR_EXCERPT_CHARS);
    } catch {
      excerpt = "";
    }
    throw new ModelAccessError(
      "http",
      excerpt !== ""
        ? `HTTP ${response.status}: ${excerpt}`
        : `HTTP ${response.status}`,
      { status: response.status },
    );
  }
  if (response.body === null) {
    throw invalidResponse("model response has no body");
  }
  return response;
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions
// ---------------------------------------------------------------------------

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

export async function* streamOpenAiChat(
  endpoint: ModelEndpoint,
  request: ModelRequest,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): AsyncGenerator<ModelEvent> {
  const baseUrl = prepare(endpoint, request);
  const messages: Record<string, unknown>[] = [];
  if (request.system !== undefined && request.system.length > 0) {
    messages.push({ role: "system", content: request.system });
  }
  for (const message of request.messages) {
    if (message.role === "tool") {
      messages.push({
        role: "tool",
        tool_call_id: message.toolCallId,
        content: message.content,
      });
    } else if (
      message.role === "assistant" &&
      message.toolCalls !== undefined &&
      message.toolCalls.length > 0
    ) {
      messages.push({
        role: "assistant",
        content: message.content.length > 0 ? message.content : null,
        tool_calls: toolCallItems(message.toolCalls).map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        })),
      });
    } else {
      messages.push({ role: message.role, content: message.content });
    }
  }
  const body: Record<string, unknown> = {
    model: request.model,
    messages,
    stream: true,
  };
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        parameters: tool.parameters,
      },
    }));
  }
  if (request.maxOutputTokens !== undefined) {
    body["max_tokens"] = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) {
    body["temperature"] = request.temperature;
  }
  if (request.effort !== undefined) {
    body["reasoning_effort"] = request.effort;
  }

  const response = await fetchSse(
    `${baseUrl}/chat/completions`,
    {
      Authorization: `Bearer ${endpoint.apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body,
    fetchFn,
    signal,
  );

  const pending = new Map<number, PendingToolCall>();
  let finishReason: string | undefined;
  let usage: ModelUsage | undefined;
  let toolsEmitted = false;

  function* pendingToolEvents(): Generator<ModelEvent> {
    if (toolsEmitted) return;
    toolsEmitted = true;
    const indexes = [...pending.keys()].sort((a, b) => a - b);
    for (const index of indexes) {
      const tool = pending.get(index);
      if (tool === undefined) continue;
      yield makeToolCallEvent(tool.id, tool.name, tool.arguments, "openai-chat");
    }
    pending.clear();
  }

  for await (const payload of parseSseData(response)) {
    if (payload.trim() === "[DONE]") break;
    const chunk = parsePayload(payload, "openai-chat chunk");
    const chunkUsage = extractUsage(
      fieldRecord(chunk, "usage", "openai-chat chunk"),
      "prompt_tokens",
      "completion_tokens",
    );
    if (chunkUsage !== undefined) usage = chunkUsage;
    const choices = fieldArray(chunk, "choices", "openai-chat chunk");
    if (choices === undefined) continue;
    for (const choiceValue of choices) {
      const choice = asRecord(choiceValue, "openai-chat choice");
      const choiceFinish = fieldString(choice, "finish_reason", "openai-chat choice");
      if (choiceFinish !== undefined) {
        finishReason = choiceFinish;
      }
      const delta = fieldRecord(choice, "delta", "openai-chat choice");
      if (delta === undefined) continue;
      const content = fieldString(delta, "content", "openai-chat delta");
      if (content !== undefined && content !== "") {
        yield { type: "text_delta", text: content };
      }
      const toolCalls = fieldArray(delta, "tool_calls", "openai-chat delta");
      if (toolCalls === undefined) continue;
      for (let position = 0; position < toolCalls.length; position += 1) {
        const toolCallValue = toolCalls[position];
        if (toolCallValue === undefined) continue;
        const toolCall = asRecord(toolCallValue, "openai-chat delta.tool_calls entry");
        const index =
          fieldNumber(toolCall, "index", "openai-chat delta.tool_calls entry") ??
          position;
        let entry = pending.get(index);
        if (entry === undefined) {
          entry = { id: "", name: "", arguments: "" };
          pending.set(index, entry);
        }
        const id = fieldString(toolCall, "id", "openai-chat delta.tool_calls entry");
        if (id !== undefined && id !== "") entry.id = id;
        const fn = fieldRecord(toolCall, "function", "openai-chat delta.tool_calls entry");
        if (fn !== undefined) {
          const name = fieldString(fn, "name", "openai-chat tool call function");
          if (name !== undefined && name !== "") entry.name = name;
          const args = fieldString(fn, "arguments", "openai-chat tool call function");
          if (args !== undefined) entry.arguments += args;
        }
      }
    }
    if (finishReason !== undefined) {
      yield* pendingToolEvents();
    }
  }
  // The stream ended ([DONE] or EOF). Tool calls are emitted before done;
  // the finish reason falls back to "stop" when the provider omitted it.
  yield* pendingToolEvents();
  yield doneEvent(finishReason ?? "stop", usage);
}

// ---------------------------------------------------------------------------
// OpenAI Responses
// ---------------------------------------------------------------------------
// Mapping notes: system texts go to `instructions`. Assistant tool calls
// become `function_call` items; tool results become
// `function_call_output` items keyed by call id.

export async function* streamOpenAiResponses(
  endpoint: ModelEndpoint,
  request: ModelRequest,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): AsyncGenerator<ModelEvent> {
  const baseUrl = prepare(endpoint, request);
  const input: Record<string, unknown>[] = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      continue; // Carried by `instructions` instead.
    }
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId,
        output: message.content,
      });
    } else if (
      message.role === "assistant" &&
      message.toolCalls !== undefined &&
      message.toolCalls.length > 0
    ) {
      if (message.content.length > 0) {
        input.push({
          role: "assistant",
          content: [{ type: "output_text", text: message.content }],
        });
      }
      for (const call of toolCallItems(message.toolCalls)) {
        input.push({
          type: "function_call",
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
        });
      }
    } else {
      input.push({ role: message.role, content: message.content });
    }
  }
  const body: Record<string, unknown> = {
    model: request.model,
    input,
    stream: true,
  };
  const instructions = joinedSystem(request);
  if (instructions !== undefined) {
    body["instructions"] = instructions;
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = request.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      parameters: tool.parameters,
    }));
  }
  if (request.maxOutputTokens !== undefined) {
    body["max_output_tokens"] = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) {
    body["temperature"] = request.temperature;
  }
  if (request.effort !== undefined) {
    body["reasoning"] = { effort: request.effort };
  }

  const response = await fetchSse(
    `${baseUrl}/responses`,
    {
      Authorization: `Bearer ${endpoint.apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body,
    fetchFn,
    signal,
  );

  const pending = new Map<string, PendingToolCall>();
  const pendingFor = (key: string): PendingToolCall => {
    let entry = pending.get(key);
    if (entry === undefined) {
      entry = { id: "", name: "", arguments: "" };
      pending.set(key, entry);
    }
    return entry;
  };

  for await (const payload of parseSseData(response)) {
    if (payload.trim() === "[DONE]") break;
    const event = parsePayload(payload, "openai-responses event");
    const type = fieldString(event, "type", "openai-responses event");
    if (type === undefined) {
      throw invalidResponse("openai-responses event: missing type");
    }
    switch (type) {
      case "response.output_text.delta": {
        const delta = fieldString(event, "delta", "openai-responses output_text.delta");
        if (delta !== undefined && delta !== "") {
          yield { type: "text_delta", text: delta };
        }
        break;
      }
      case "response.output_item.added": {
        const item = fieldRecord(event, "item", "openai-responses output_item.added");
        if (item !== undefined && fieldString(item, "type", "openai-responses item") === "function_call") {
          const key =
            fieldString(item, "id", "openai-responses item") ??
            fieldString(item, "call_id", "openai-responses item") ??
            `pending-${pending.size}`;
          const entry = pendingFor(key);
          const callId = fieldString(item, "call_id", "openai-responses item");
          if (callId !== undefined && callId !== "") entry.id = callId;
          const name = fieldString(item, "name", "openai-responses item");
          if (name !== undefined && name !== "") entry.name = name;
          const args = fieldString(item, "arguments", "openai-responses item");
          if (args !== undefined && entry.arguments === "") entry.arguments = args;
        }
        break;
      }
      case "response.function_call_arguments.delta": {
        const delta = fieldString(
          event,
          "delta",
          "openai-responses function_call_arguments.delta",
        );
        const itemId =
          fieldString(event, "item_id", "openai-responses function_call_arguments.delta") ??
          `pending-${pending.size}`;
        const entry = pendingFor(itemId);
        if (delta !== undefined) entry.arguments += delta;
        break;
      }
      case "response.output_item.done": {
        const item = fieldRecord(event, "item", "openai-responses output_item.done");
        if (item !== undefined && fieldString(item, "type", "openai-responses item") === "function_call") {
          const callId =
            fieldString(item, "call_id", "openai-responses item") ??
            fieldString(item, "id", "openai-responses item") ??
            "";
          const itemId =
            fieldString(item, "id", "openai-responses item") ??
            fieldString(item, "call_id", "openai-responses item");
          let entry: PendingToolCall | undefined;
          let entryKey: string | undefined;
          if (itemId !== undefined) {
            entry = pending.get(itemId);
            entryKey = itemId;
          }
          if (entry === undefined && callId !== "") {
            for (const [key, candidate] of pending) {
              if (candidate.id === callId) {
                entry = candidate;
                entryKey = key;
                break;
              }
            }
          }
          if (entry === undefined) {
            entry = { id: "", name: "", arguments: "" };
            entryKey = `pending-${pending.size}`;
            pending.set(entryKey, entry);
          }
          if (callId !== "") entry.id = callId;
          const name = fieldString(item, "name", "openai-responses item");
          if (name !== undefined && name !== "") entry.name = name;
          const args = fieldString(item, "arguments", "openai-responses item");
          if (args !== undefined) entry.arguments = args;
          const finished = makeToolCallEvent(
            entry.id,
            entry.name,
            entry.arguments,
            "openai-responses",
          );
          if (entryKey !== undefined) pending.delete(entryKey);
          yield finished;
        }
        break;
      }
      case "response.completed": {
        const resp = fieldRecord(event, "response", "openai-responses completed");
        const usage = extractUsage(
          resp !== undefined ? fieldRecord(resp, "usage", "openai-responses response") : undefined,
          "input_tokens",
          "output_tokens",
        );
        for (const entry of pending.values()) {
          yield makeToolCallEvent(entry.id, entry.name, entry.arguments, "openai-responses");
        }
        pending.clear();
        const status =
          resp !== undefined ? fieldString(resp, "status", "openai-responses response") : undefined;
        yield doneEvent(status ?? "completed", usage);
        return;
      }
      case "error": {
        const errRecord = fieldRecord(event, "error", "openai-responses error");
        const message =
          (errRecord !== undefined
            ? fieldString(errRecord, "message", "openai-responses error")
            : undefined) ?? fieldString(event, "message", "openai-responses error");
        throw invalidResponse(
          `openai-responses error event${message !== undefined ? `: ${message}` : ""}`,
        );
      }
      default:
        break;
    }
  }
  throw invalidResponse(
    "openai-responses stream ended before response.completed",
  );
}

// ---------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------
// Mapping notes (strict Anthropic shape): assistant tool calls become
// `tool_use` content blocks; tool results become `tool_result` blocks in
// a user message, keyed by the tool_use id.

export async function* streamAnthropicMessages(
  endpoint: ModelEndpoint,
  request: ModelRequest,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): AsyncGenerator<ModelEvent> {
  const baseUrl = prepare(endpoint, request);
  const messages: { role: string; content: unknown }[] = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      continue; // Carried by the top-level `system` field instead.
    }
    if (message.role === "tool") {
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: message.toolCallId,
            content: message.content,
          },
        ],
      });
    } else if (
      message.role === "assistant" &&
      message.toolCalls !== undefined &&
      message.toolCalls.length > 0
    ) {
      const blocks: Record<string, unknown>[] = [];
      if (message.content.length > 0) {
        blocks.push({ type: "text", text: message.content });
      }
      for (const call of message.toolCalls) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: toolInputObject(call.arguments),
        });
      }
      messages.push({ role: "assistant", content: blocks });
    } else {
      messages.push({ role: message.role, content: message.content });
    }
  }
  const body: Record<string, unknown> = {
    model: request.model,
    messages,
    // Anthropic requires max_tokens; fall back to a generous default.
    max_tokens: request.maxOutputTokens ?? 4096,
  };
  const system = joinedSystem(request);
  if (system !== undefined) {
    body["system"] = system;
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = request.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description !== undefined ? { description: tool.description } : {}),
      input_schema: tool.parameters,
    }));
  }
  if (request.temperature !== undefined) {
    body["temperature"] = request.temperature;
  }
  if (request.effort !== undefined) {
    body["output_config"] = { effort: request.effort };
  }

  const response = await fetchSse(
    `${baseUrl}/v1/messages`,
    {
      "x-api-key": endpoint.apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body,
    fetchFn,
    signal,
  );

  const pending = new Map<number, PendingToolCall>();
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let finishReason: string | undefined;

  function* pendingToolEvents(): Generator<ModelEvent> {
    const indexes = [...pending.keys()].sort((a, b) => a - b);
    for (const index of indexes) {
      const tool = pending.get(index);
      if (tool === undefined) continue;
      yield makeToolCallEvent(tool.id, tool.name, tool.arguments, "anthropic-messages");
    }
    pending.clear();
  }

  for await (const payload of parseSseData(response)) {
    if (payload.trim() === "[DONE]") break;
    const event = parsePayload(payload, "anthropic-messages event");
    const type = fieldString(event, "type", "anthropic-messages event");
    if (type === undefined) {
      throw invalidResponse("anthropic-messages event: missing type");
    }
    switch (type) {
      case "message_start": {
        const message = fieldRecord(event, "message", "anthropic-messages message_start");
        const usage =
          message !== undefined
            ? fieldRecord(message, "usage", "anthropic-messages message")
            : undefined;
        if (usage !== undefined) {
          inputTokens = fieldNumber(usage, "input_tokens", "anthropic-messages usage") ?? inputTokens;
          outputTokens = fieldNumber(usage, "output_tokens", "anthropic-messages usage") ?? outputTokens;
        }
        break;
      }
      case "content_block_start": {
        const index = requiredNumberField(event, "index", "anthropic-messages content_block_start");
        const block = fieldRecord(event, "content_block", "anthropic-messages content_block_start");
        if (block !== undefined) {
          const blockType = fieldString(block, "type", "anthropic-messages content_block");
          if (blockType === "text") {
            const text = fieldString(block, "text", "anthropic-messages content_block");
            if (text !== undefined && text !== "") {
              yield { type: "text_delta", text };
            }
          } else if (blockType === "tool_use") {
            pending.set(index, {
              id: fieldString(block, "id", "anthropic-messages content_block") ?? "",
              name: fieldString(block, "name", "anthropic-messages content_block") ?? "",
              arguments: "",
            });
          }
        }
        break;
      }
      case "content_block_delta": {
        const index = requiredNumberField(event, "index", "anthropic-messages content_block_delta");
        const delta = fieldRecord(event, "delta", "anthropic-messages content_block_delta");
        if (delta !== undefined) {
          const deltaType = fieldString(delta, "type", "anthropic-messages delta");
          if (deltaType === "text_delta") {
            const text = fieldString(delta, "text", "anthropic-messages delta");
            if (text !== undefined && text !== "") {
              yield { type: "text_delta", text };
            }
          } else if (deltaType === "input_json_delta") {
            const partial = fieldString(delta, "partial_json", "anthropic-messages delta") ?? "";
            let entry = pending.get(index);
            if (entry === undefined) {
              entry = { id: "", name: "", arguments: "" };
              pending.set(index, entry);
            }
            entry.arguments += partial;
          }
        }
        break;
      }
      case "content_block_stop": {
        const index = requiredNumberField(event, "index", "anthropic-messages content_block_stop");
        const entry = pending.get(index);
        if (entry !== undefined) {
          pending.delete(index);
          yield makeToolCallEvent(entry.id, entry.name, entry.arguments, "anthropic-messages");
        }
        break;
      }
      case "message_delta": {
        const delta = fieldRecord(event, "delta", "anthropic-messages message_delta");
        const stopReason =
          delta !== undefined ? fieldString(delta, "stop_reason", "anthropic-messages delta") : undefined;
        if (stopReason !== undefined) {
          finishReason = stopReason;
        }
        const usage = fieldRecord(event, "usage", "anthropic-messages message_delta");
        if (usage !== undefined) {
          inputTokens = fieldNumber(usage, "input_tokens", "anthropic-messages usage") ?? inputTokens;
          outputTokens = fieldNumber(usage, "output_tokens", "anthropic-messages usage") ?? outputTokens;
        }
        break;
      }
      case "message_stop": {
        yield* pendingToolEvents();
        const usage: ModelUsage | undefined =
          inputTokens !== undefined || outputTokens !== undefined
            ? {
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
              }
            : undefined;
        yield doneEvent(finishReason ?? "stop", usage);
        return;
      }
      case "error": {
        const errRecord = fieldRecord(event, "error", "anthropic-messages error");
        const message =
          errRecord !== undefined
            ? fieldString(errRecord, "message", "anthropic-messages error")
            : undefined;
        throw invalidResponse(
          `anthropic-messages error event${message !== undefined ? `: ${message}` : ""}`,
        );
      }
      default:
        break;
    }
  }
  throw invalidResponse("anthropic-messages stream ended before message_stop");
}

// ---------------------------------------------------------------------------
// Gemini
// ---------------------------------------------------------------------------
// Mapping notes (strict Gemini shape): assistant tool calls become
// `functionCall` parts on the model turn; tool results become
// `functionResponse` parts on a user turn, matched by function name.

export async function* streamGemini(
  endpoint: ModelEndpoint,
  request: ModelRequest,
  fetchFn: typeof fetch,
  signal: AbortSignal,
): AsyncGenerator<ModelEvent> {
  const baseUrl = prepare(endpoint, request);
  const contents: Record<string, unknown>[] = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      continue; // Carried by `systemInstruction` instead.
    }
    if (message.role === "tool") {
      contents.push({
        role: "user",
        parts: [
          {
            functionResponse: {
              name: message.toolName ?? message.toolCallId,
              response: { result: message.content },
            },
          },
        ],
      });
    } else if (
      message.role === "assistant" &&
      message.toolCalls !== undefined &&
      message.toolCalls.length > 0
    ) {
      const parts: Record<string, unknown>[] = [];
      if (message.content.length > 0) {
        parts.push({ text: message.content });
      }
      for (const call of message.toolCalls) {
        parts.push({
          functionCall: {
            name: call.name,
            args: toolInputObject(call.arguments),
          },
        });
      }
      contents.push({ role: "model", parts });
    } else {
      const role = message.role === "assistant" ? "model" : "user";
      contents.push({ role, parts: [{ text: message.content }] });
    }
  }
  const body: Record<string, unknown> = { contents };
  const system = joinedSystem(request);
  if (system !== undefined) {
    body["systemInstruction"] = { parts: [{ text: system }] };
  }
  const generationConfig: Record<string, unknown> = {};
  if (request.maxOutputTokens !== undefined) {
    generationConfig["maxOutputTokens"] = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) {
    generationConfig["temperature"] = request.temperature;
  }
  if (request.effort !== undefined) {
    generationConfig["thinkingConfig"] = {
      thinkingLevel:
        request.effort === "xhigh" || request.effort === "max"
          ? "high"
          : request.effort,
    };
  }
  if (Object.keys(generationConfig).length > 0) {
    body["generationConfig"] = generationConfig;
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          parameters: tool.parameters,
        })),
      },
    ];
  }

  const response = await fetchSse(
    `${baseUrl}/models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`,
    {
      "x-goog-api-key": endpoint.apiKey,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body,
    fetchFn,
    signal,
  );

  let toolCounter = 0;
  for await (const payload of parseSseData(response)) {
    if (payload.trim() === "[DONE]") break;
    const chunk = parsePayload(payload, "gemini chunk");
    const errorRecord = fieldRecord(chunk, "error", "gemini chunk");
    if (errorRecord !== undefined) {
      const message = fieldString(errorRecord, "message", "gemini error");
      throw invalidResponse(
        `gemini error${message !== undefined ? `: ${message}` : ""}`,
      );
    }
    const candidates = fieldArray(chunk, "candidates", "gemini chunk");
    if (candidates === undefined || candidates.length === 0) continue;
    const candidateValue = candidates[0];
    if (candidateValue === undefined) continue;
    const candidate = asRecord(candidateValue, "gemini candidate");
    const content = fieldRecord(candidate, "content", "gemini candidate");
    if (content !== undefined) {
      const parts = fieldArray(content, "parts", "gemini content");
      if (parts !== undefined) {
        for (const partValue of parts) {
          const part = asRecord(partValue, "gemini part");
          const text = fieldString(part, "text", "gemini part");
          if (text !== undefined && text !== "") {
            yield { type: "text_delta", text };
          }
          const functionCall = fieldRecord(part, "functionCall", "gemini part");
          if (functionCall !== undefined) {
            const name = fieldString(functionCall, "name", "gemini functionCall");
            if (name === undefined || name === "") {
              throw invalidResponse("gemini functionCall: missing name");
            }
            const args: unknown = functionCall["args"] ?? {};
            yield {
              type: "tool_call",
              call: { id: `gemini-${toolCounter}`, name, arguments: args },
            };
            toolCounter += 1;
          }
        }
      }
    }
    const finishReason = fieldString(candidate, "finishReason", "gemini candidate");
    if (finishReason !== undefined) {
      yield doneEvent(finishReason);
      return;
    }
  }
  throw invalidResponse("gemini stream ended before a finishReason");
}
