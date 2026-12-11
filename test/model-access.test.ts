import { describe, expect, test } from "bun:test";
import {
  ModelAccessError,
  createFakeModelClient,
  createHttpModelClient,
  parseSseData,
  sseResponse,
  staticModelClient,
  type ModelAccessErrorKind,
  type ModelClient,
  type ModelEndpoint,
  type ModelEvent,
  type ModelRequest,
} from "../src/runtime/model-access/index.ts";

interface CapturedCall {
  url: string;
  init: RequestInit | undefined;
}

function urlOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (typeof input === "object" && input !== null && "url" in input) {
    const url: unknown = (input as { url?: unknown }).url;
    if (typeof url === "string") return url;
  }
  throw new Error("fake fetch received an unexpected input");
}

function headerOf(init: RequestInit | undefined, name: string): string | undefined {
  const headers = init?.headers;
  if (headers === undefined) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      const key = entry[0];
      const value = entry[1];
      if (key?.toLowerCase() === name.toLowerCase()) return value;
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase() && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error("expected a JSON array");
  }
  return value;
}

function bodyRecord(call: CapturedCall): Record<string, unknown> {
  const body = call.init?.body;
  if (typeof body !== "string") {
    throw new Error("expected a string request body");
  }
  const parsed: unknown = JSON.parse(body);
  return asRecord(parsed);
}

type FetchImpl = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/** Wrap a fake fetch with Bun's `fetch.preconnect` so it satisfies `typeof fetch`. */
function asFetch(impl: FetchImpl): typeof fetch {
  return Object.assign(impl, {
    preconnect: (
      _url: string | URL,
      _options?: { dns?: boolean; tcp?: boolean; http?: boolean; https?: boolean },
    ): void => {
      // No-op: fake fetches have nothing to preconnect to.
    },
  });
}

function capturingFetch(handler: (call: CapturedCall) => Response | Promise<Response>): {
  fetchFn: typeof fetch;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  const fetchFn = asFetch(async (input, init) => {
    const call: CapturedCall = { url: urlOf(input), init };
    calls.push(call);
    return handler(call);
  });
  return { fetchFn, calls };
}

function sseJson(values: readonly unknown[]): string[] {
  return values.map((value) => (typeof value === "string" ? value : JSON.stringify(value)));
}

async function collect(
  client: ModelClient,
  endpoint: ModelEndpoint,
  request: ModelRequest,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of client.stream(endpoint, request, options)) {
    events.push(event);
  }
  return events;
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

function expectModelError(
  error: unknown,
  kind: ModelAccessErrorKind,
  status?: number,
): ModelAccessError {
  expect(error).toBeInstanceOf(ModelAccessError);
  if (!(error instanceof ModelAccessError)) {
    throw new Error("expected a ModelAccessError");
  }
  expect(error.kind).toBe(kind);
  if (status !== undefined) {
    expect(error.status).toBe(status);
  }
  return error;
}

function makeAbortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

/** A fetch that never resolves until its signal aborts. */
function hangingFetch(): { fetchFn: typeof fetch; started: Promise<void> } {
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const fetchFn = asFetch((_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      markStarted?.();
      const signal = init?.signal;
      if (signal?.aborted === true) {
        reject(makeAbortError());
        return;
      }
      signal?.addEventListener(
        "abort",
        () => {
          reject(makeAbortError());
        },
        { once: true },
      );
    }));
  return { fetchFn, started };
}

const openAiChatEndpoint: ModelEndpoint = {
  baseUrl: "https://api.example.test/v1/",
  apiKey: "test-key",
  protocol: "openai-chat",
};

describe("openai-chat adapter", () => {
  test("streams text across chunks split mid-line and maps the request", async () => {
    const firstLine = `data: ${JSON.stringify({
      choices: [{ delta: { content: "Hello" }, finish_reason: null }],
    })}\n\n`;
    const splitAt = firstLine.indexOf("Hel") + 3;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(firstLine.slice(0, splitAt)));
        controller.enqueue(encoder.encode(firstLine.slice(splitAt)));
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: " world" }, finish_reason: null }],
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 3, completion_tokens: 2 },
            })}\n\n`,
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    const { fetchFn, calls } = capturingFetch(
      () => new Response(stream, { status: 200 }),
    );
    const client = createHttpModelClient(fetchFn);
    const events = await collect(client, openAiChatEndpoint, {
      model: "test-model",
      system: "You are helpful.",
      messages: [{ role: "user", content: "Say hello" }],
    });
    expect(events).toEqual([
      { type: "text_delta", text: "Hello" },
      { type: "text_delta", text: " world" },
      {
        type: "done",
        finishReason: "stop",
        usage: { inputTokens: 3, outputTokens: 2 },
      },
    ]);
    const call = calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    expect(call.url).toBe("https://api.example.test/v1/chat/completions");
    expect(headerOf(call.init, "authorization")).toBe("Bearer test-key");
    expect(headerOf(call.init, "content-type")).toBe("application/json");
    const body = bodyRecord(call);
    expect(body["model"]).toBe("test-model");
    expect(body["stream"]).toBe(true);
    const messages = asArray(body["messages"]);
    expect(messages).toHaveLength(2);
    expect(asRecord(messages[0])["role"]).toBe("system");
    expect(asRecord(messages[0])["content"]).toBe("You are helpful.");
    expect(asRecord(messages[1])["role"]).toBe("user");
  });

  test("accumulates delta.tool_calls by index and emits at finish", async () => {
    const { fetchFn, calls } = capturingFetch(() =>
      sseResponse(
        sseJson([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      type: "function",
                      function: { name: "get_weather", arguments: "{\"cit" },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: "y\":\"Paris\"}" } },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          "[DONE]",
        ]),
      ),
    );
    const client = createHttpModelClient(fetchFn);
    const events = await collect(client, openAiChatEndpoint, {
      model: "test-model",
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools: [
        {
          name: "get_weather",
          description: "Get the weather",
          parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      ],
    });
    expect(events).toEqual([
      {
        type: "tool_call",
        call: { id: "call_1", name: "get_weather", arguments: { city: "Paris" } },
      },
      { type: "done", finishReason: "tool_calls" },
    ]);
    const call = calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    const tools = asArray(bodyRecord(call)["tools"]);
    expect(tools).toHaveLength(1);
    expect(asRecord(tools[0])).toEqual({
      type: "function",
      function: {
        name: "get_weather",
        description: "Get the weather",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    });
  });

  test("invalid JSON in tool arguments is an invalid_response error", async () => {
    const { fetchFn } = capturingFetch(() =>
      sseResponse(
        sseJson([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: { name: "broken", arguments: "{not json" },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
          "[DONE]",
        ]),
      ),
    );
    const client = createHttpModelClient(fetchFn);
    const error = await captureError(
      collect(client, openAiChatEndpoint, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expectModelError(error, "invalid_response");
  });
});

describe("openai-responses adapter", () => {
  const endpoint: ModelEndpoint = {
    baseUrl: "https://api.example.test/v1",
    apiKey: "test-key",
    protocol: "openai-responses",
  };

  test("streams output text, maps instructions and tool outputs, and reports usage", async () => {
    const { fetchFn, calls } = capturingFetch(() =>
      sseResponse(
        sseJson([
          { type: "response.created", response: { status: "in_progress" } },
          { type: "response.output_text.delta", delta: "Hello " },
          { type: "response.output_text.delta", delta: "there" },
          {
            type: "response.completed",
            response: {
              status: "completed",
              usage: { input_tokens: 7, output_tokens: 3 },
            },
          },
        ]),
      ),
    );
    const client = createHttpModelClient(fetchFn);
    const events = await collect(client, endpoint, {
      model: "test-model",
      system: "Be brief.",
      messages: [
        { role: "user", content: "Hi" },
        { role: "tool", toolCallId: "call_1", content: "tool result" },
      ],
    });
    expect(events).toEqual([
      { type: "text_delta", text: "Hello " },
      { type: "text_delta", text: "there" },
      {
        type: "done",
        finishReason: "completed",
        usage: { inputTokens: 7, outputTokens: 3 },
      },
    ]);
    const call = calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    expect(call.url).toBe("https://api.example.test/v1/responses");
    expect(headerOf(call.init, "authorization")).toBe("Bearer test-key");
    const body = bodyRecord(call);
    expect(body["instructions"]).toBe("Be brief.");
    const input = asArray(body["input"]);
    expect(input).toHaveLength(2);
    expect(asRecord(input[0])).toEqual({ role: "user", content: "Hi" });
    expect(asRecord(input[1])).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "tool result",
    });
  });

  test("accumulates function call arguments and emits on output_item.done", async () => {
    const { fetchFn } = capturingFetch(() =>
      sseResponse(
        sseJson([
          {
            type: "response.output_item.added",
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_9",
              name: "lookup",
              arguments: "",
            },
          },
          {
            type: "response.function_call_arguments.delta",
            item_id: "fc_1",
            delta: "{\"q\":",
          },
          {
            type: "response.function_call_arguments.delta",
            item_id: "fc_1",
            delta: "\"x\"}",
          },
          {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              id: "fc_1",
              call_id: "call_9",
              name: "lookup",
              arguments: "{\"q\":\"x\"}",
            },
          },
          {
            type: "response.completed",
            response: {
              status: "completed",
              usage: { input_tokens: 4, output_tokens: 2 },
            },
          },
        ]),
      ),
    );
    const client = createHttpModelClient(fetchFn);
    const events = await collect(client, endpoint, {
      model: "test-model",
      messages: [{ role: "user", content: "Look up x" }],
    });
    expect(events).toEqual([
      { type: "tool_call", call: { id: "call_9", name: "lookup", arguments: { q: "x" } } },
      {
        type: "done",
        finishReason: "completed",
        usage: { inputTokens: 4, outputTokens: 2 },
      },
    ]);
  });
});

describe("anthropic-messages adapter", () => {
  test("streams text and tool_use blocks and reports usage from message events", async () => {
    const { fetchFn, calls } = capturingFetch(() =>
      sseResponse(
        sseJson([
          {
            type: "message_start",
            message: { usage: { input_tokens: 10, output_tokens: 1 } },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Hi " },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} },
          },
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "input_json_delta", partial_json: "{\"q\":\"x\"}" },
          },
          { type: "content_block_stop", index: 1 },
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use" },
            usage: { output_tokens: 5 },
          },
          { type: "message_stop" },
        ]),
      ),
    );
    const client = createHttpModelClient(fetchFn);
    const endpoint: ModelEndpoint = {
      baseUrl: "https://api.anthropic.test",
      apiKey: "anthropic-key",
      protocol: "anthropic-messages",
    };
    const events = await collect(client, endpoint, {
      model: "test-model",
      system: "You are concise.",
      messages: [
        { role: "system", content: "Be accurate." },
        { role: "user", content: "Look up x" },
        { role: "tool", toolCallId: "toolu_0", content: "earlier result" },
      ],
      maxOutputTokens: 512,
      tools: [
        {
          name: "lookup",
          description: "Look something up",
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      ],
    });
    expect(events).toEqual([
      { type: "text_delta", text: "Hi " },
      { type: "tool_call", call: { id: "toolu_1", name: "lookup", arguments: { q: "x" } } },
      {
        type: "done",
        finishReason: "tool_use",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ]);
    const call = calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    expect(call.url).toBe("https://api.anthropic.test/v1/messages");
    expect(headerOf(call.init, "x-api-key")).toBe("anthropic-key");
    expect(headerOf(call.init, "anthropic-version")).toBe("2023-06-01");
    const body = bodyRecord(call);
    expect(body["system"]).toBe("You are concise.\n\nBe accurate.");
    expect(body["max_tokens"]).toBe(512);
    const messages = asArray(body["messages"]);
    expect(messages).toHaveLength(2);
    expect(asRecord(messages[0])).toEqual({ role: "user", content: "Look up x" });
    expect(asRecord(messages[1])).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_0", content: "earlier result" }],
    });
    const tools = asArray(body["tools"]);
    expect(asRecord(tools[0])).toEqual({
      name: "lookup",
      description: "Look something up",
      input_schema: { type: "object", properties: { q: { type: "string" } } },
    });
  });
});

describe("gemini adapter", () => {
  test("streams text and functionCall parts with a synthesized tool call id", async () => {
    const { fetchFn, calls } = capturingFetch(() =>
      sseResponse(
        sseJson([
          {
            candidates: [
              { content: { role: "model", parts: [{ text: "Hello" }] } },
            ],
          },
          {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ functionCall: { name: "search", args: { query: "x" } } }],
                },
                finishReason: "STOP",
              },
            ],
          },
        ]),
      ),
    );
    const client = createHttpModelClient(fetchFn);
    const endpoint: ModelEndpoint = {
      baseUrl: "https://generativelanguage.googleapis.test/v1beta",
      apiKey: "gemini-key",
      protocol: "gemini",
    };
    const events = await collect(client, endpoint, {
      model: "test-model",
      system: "Be helpful.",
      messages: [
        { role: "user", content: "Search for x" },
        { role: "assistant", content: "Searching." },
      ],
      maxOutputTokens: 256,
      temperature: 0.5,
      tools: [
        {
          name: "search",
          description: "Search the web",
          parameters: { type: "object", properties: { query: { type: "string" } } },
        },
      ],
    });
    expect(events).toEqual([
      { type: "text_delta", text: "Hello" },
      {
        type: "tool_call",
        call: { id: "gemini-0", name: "search", arguments: { query: "x" } },
      },
      { type: "done", finishReason: "STOP" },
    ]);
    const call = calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    expect(call.url).toBe(
      "https://generativelanguage.googleapis.test/v1beta/models/test-model:streamGenerateContent?alt=sse",
    );
    expect(headerOf(call.init, "x-goog-api-key")).toBe("gemini-key");
    const body = bodyRecord(call);
    expect(asRecord(body["systemInstruction"])).toEqual({
      parts: [{ text: "Be helpful." }],
    });
    expect(body["generationConfig"]).toEqual({
      maxOutputTokens: 256,
      temperature: 0.5,
    });
    const contents = asArray(body["contents"]);
    expect(contents).toHaveLength(2);
    expect(asRecord(contents[1])["role"]).toBe("model");
    const tools = asArray(body["tools"]);
    const declarations = asArray(asRecord(tools[0])["functionDeclarations"]);
    expect(asRecord(declarations[0])["name"]).toBe("search");
  });
});

describe("effort mapping", () => {
  const simpleRequest = {
    model: "test-model",
    messages: [{ role: "user", content: "hi" }] as const,
  };

  test("chat sends reasoning_effort, responses sends reasoning.effort", async () => {
    const chat = capturingFetch(() => sseResponse(["[DONE]"]));
    await collect(createHttpModelClient(chat.fetchFn), openAiChatEndpoint, {
      ...simpleRequest,
      effort: "high",
    });
    expect(bodyRecord(chat.calls[0] as CapturedCall)["reasoning_effort"]).toBe("high");

    const responses = capturingFetch(() =>
      sseResponse(
        sseJson([
          { type: "response.completed", response: { status: "completed" } },
        ]),
      ),
    );
    await collect(
      createHttpModelClient(responses.fetchFn),
      { baseUrl: "https://api.example.test/v1", apiKey: "k", protocol: "openai-responses" },
      { ...simpleRequest, effort: "medium" },
    );
    expect(bodyRecord(responses.calls[0] as CapturedCall)["reasoning"]).toEqual({
      effort: "medium",
    });
  });

  test("anthropic sends output_config.effort, gemini maps max to high thinking level", async () => {
    const anthropic = capturingFetch(() =>
      sseResponse(sseJson([{ type: "message_stop" }])),
    );
    await collect(
      createHttpModelClient(anthropic.fetchFn),
      { baseUrl: "https://api.example.test", apiKey: "k", protocol: "anthropic-messages" },
      { ...simpleRequest, effort: "low" },
    );
    expect(bodyRecord(anthropic.calls[0] as CapturedCall)["output_config"]).toEqual({
      effort: "low",
    });

    const gemini = capturingFetch(() =>
      sseResponse(
        sseJson([{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }]),
      ),
    );
    await collect(
      createHttpModelClient(gemini.fetchFn),
      { baseUrl: "https://api.example.test/v1beta", apiKey: "k", protocol: "gemini" },
      { ...simpleRequest, effort: "max" },
    );
    const geminiBody = bodyRecord(gemini.calls[0] as CapturedCall);
    expect(asRecord(geminiBody["generationConfig"])["thinkingConfig"]).toEqual({
      thinkingLevel: "high",
    });
  });

  test("invalid effort is rejected before fetch", async () => {
    const { fetchFn, calls } = capturingFetch(() => sseResponse(["[DONE]"]));
    const bad = {
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
      effort: "turbo",
    } as unknown as ModelRequest;
    const error = await captureError(
      collect(createHttpModelClient(fetchFn), openAiChatEndpoint, bad),
    );
    expectModelError(error, "invalid_request");
    expect(calls).toHaveLength(0);
  });
});

describe("structured tool history mapping", () => {
  const history: ModelRequest["messages"] = [
    { role: "user", content: "weather?" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Oslo" } }],
    },
    { role: "tool", toolCallId: "call_1", toolName: "get_weather", content: "sunny" },
  ];

  test("openai-chat replays assistant tool_calls and tool_call_id strictly", async () => {
    const { fetchFn, calls } = capturingFetch(() => sseResponse(["[DONE]"]));
    const client = createHttpModelClient(fetchFn);
    await collect(client, openAiChatEndpoint, { model: "test-model", messages: history });
    const call = calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    const messages = asArray(bodyRecord(call)["messages"]);
    expect(asRecord(messages[1])).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "get_weather", arguments: '{"city":"Oslo"}' },
        },
      ],
    });
    expect(asRecord(messages[2])).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "sunny",
    });
  });

  test("openai-responses replays function_call and function_call_output items", async () => {
    const { fetchFn, calls } = capturingFetch(() =>
      sseResponse(
        sseJson([
          {
            type: "response.completed",
            response: { status: "completed", usage: { input_tokens: 3, output_tokens: 2 } },
          },
        ]),
      ),
    );
    const client = createHttpModelClient(fetchFn);
    const endpoint: ModelEndpoint = {
      baseUrl: "https://api.example.test/v1",
      apiKey: "test-key",
      protocol: "openai-responses",
    };
    await collect(client, endpoint, { model: "test-model", messages: history });
    const call = calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    const input = asArray(bodyRecord(call)["input"]);
    expect(asRecord(input[1])).toEqual({
      type: "function_call",
      call_id: "call_1",
      name: "get_weather",
      arguments: '{"city":"Oslo"}',
    });
    expect(asRecord(input[2])).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "sunny",
    });
  });

  test("anthropic replays tool_use and tool_result blocks", async () => {
    const { fetchFn, calls } = capturingFetch(() => sseResponse(sseJson([{ type: "message_stop" }])));
    const client = createHttpModelClient(fetchFn);
    const endpoint: ModelEndpoint = {
      baseUrl: "https://api.example.test",
      apiKey: "test-key",
      protocol: "anthropic-messages",
    };
    await collect(client, endpoint, { model: "test-model", messages: history });
    const call = calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    const messages = asArray(bodyRecord(call)["messages"]);
    expect(asRecord(messages[1])).toEqual({
      role: "assistant",
      content: [{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Oslo" } }],
    });
    expect(asRecord(messages[2])).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call_1", content: "sunny" }],
    });
  });

  test("gemini replays functionCall and functionResponse parts matched by name", async () => {
    const { fetchFn, calls } = capturingFetch(() =>
      sseResponse(
        sseJson([
          { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
        ]),
      ),
    );
    const client = createHttpModelClient(fetchFn);
    const endpoint: ModelEndpoint = {
      baseUrl: "https://api.example.test/v1beta",
      apiKey: "test-key",
      protocol: "gemini",
    };
    await collect(client, endpoint, { model: "test-model", messages: history });
    const call = calls[0];
    if (call === undefined) throw new Error("fetch was not called");
    const contents = asArray(bodyRecord(call)["contents"]);
    expect(asRecord(contents[1])).toEqual({
      role: "model",
      parts: [{ functionCall: { name: "get_weather", args: { city: "Oslo" } } }],
    });
    expect(asRecord(contents[2])).toEqual({
      role: "user",
      parts: [
        { functionResponse: { name: "get_weather", response: { result: "sunny" } } },
      ],
    });
  });
});

describe("SSE parser", () => {
  test("ignores comments and non-data fields and joins multi-line data", async () => {
    const response = new Response(
      ": ping\nevent: message\ndata: one\ndata: two\n\ndata: three\n\n",
      { status: 200 },
    );
    const payloads: string[] = [];
    for await (const payload of parseSseData(response)) {
      payloads.push(payload);
    }
    expect(payloads).toEqual(["one\ntwo", "three"]);
  });
});

describe("failure handling", () => {
  test("HTTP 500 becomes a http error with status and body excerpt", async () => {
    const { fetchFn } = capturingFetch(
      () => new Response("upstream exploded", { status: 500 }),
    );
    const client = createHttpModelClient(fetchFn);
    const error = await captureError(
      collect(client, openAiChatEndpoint, {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    const modelError = expectModelError(error, "http", 500);
    expect(modelError.message).toContain("upstream exploded");
  });

  test("caller abort becomes an aborted error", async () => {
    const { fetchFn, started } = hangingFetch();
    const client = createHttpModelClient(fetchFn);
    const controller = new AbortController();
    const collecting = collect(
      client,
      openAiChatEndpoint,
      {
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
      },
      { signal: controller.signal },
    );
    await started;
    controller.abort();
    const error = await captureError(collecting);
    expectModelError(error, "aborted");
  });

  test("timeoutMs becomes a timeout error when fetch hangs", async () => {
    const { fetchFn } = hangingFetch();
    const client = createHttpModelClient(fetchFn);
    const error = await captureError(
      collect(
        client,
        openAiChatEndpoint,
        {
          model: "test-model",
          messages: [{ role: "user", content: "hi" }],
        },
        { timeoutMs: 20 },
      ),
    );
    expectModelError(error, "timeout");
  });

  test("invalid requests fail before fetch is called", async () => {
    const { fetchFn, calls } = capturingFetch(() => {
      throw new Error("fetch must not be called for an invalid request");
    });
    const client = createHttpModelClient(fetchFn);
    const emptyModel = await captureError(
      collect(client, openAiChatEndpoint, {
        model: "   ",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expectModelError(emptyModel, "invalid_request");
    const emptyMessages = await captureError(
      collect(client, openAiChatEndpoint, { model: "test-model", messages: [] }),
    );
    expectModelError(emptyMessages, "invalid_request");
    expect(calls).toHaveLength(0);
  });
});

describe("test doubles", () => {
  test("staticModelClient yields its events", async () => {
    const client = staticModelClient([
      { type: "text_delta", text: "static" },
      { type: "done", finishReason: "stop" },
    ]);
    const events = await collect(client, openAiChatEndpoint, {
      model: "test-model",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(events).toEqual([
      { type: "text_delta", text: "static" },
      { type: "done", finishReason: "stop" },
    ]);
  });

  test("createFakeModelClient yields array and async-iterable handler results", async () => {
    const seen: string[] = [];
    const arrayClient = createFakeModelClient(
      (endpoint: ModelEndpoint, request: ModelRequest) => {
        seen.push(`${endpoint.protocol}:${request.model}`);
        return [{ type: "done", finishReason: "stop" } as ModelEvent];
      },
    );
    const fromArray = await collect(arrayClient, openAiChatEndpoint, {
      model: "fake-model",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(fromArray).toEqual([{ type: "done", finishReason: "stop" }]);

    const generatorClient = createFakeModelClient(
      async function* (
        endpoint: ModelEndpoint,
        request: ModelRequest,
      ): AsyncGenerator<ModelEvent> {
        seen.push(`${endpoint.protocol}:${request.model}`);
        yield { type: "text_delta", text: "generated" };
        yield { type: "done", finishReason: "stop" };
      },
    );
    const fromGenerator = await collect(generatorClient, openAiChatEndpoint, {
      model: "fake-model",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(fromGenerator).toEqual([
      { type: "text_delta", text: "generated" },
      { type: "done", finishReason: "stop" },
    ]);
    expect(seen).toEqual(["openai-chat:fake-model", "openai-chat:fake-model"]);
  });
});
