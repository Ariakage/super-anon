import type { ToolRegistry } from "./registry.ts";
import { isPlainObject } from "./schema.ts";
import type { JsonSchema, JsonSchemaType } from "./types.ts";

/**
 * A minimal MCP (Model Context Protocol) client over a pluggable
 * transport: JSON-RPC 2.0 requests with incrementing ids, per-request
 * timeouts and abort, plus `initialize`, `tools/list`, and `tools/call`.
 *
 * This is deliberately hand-rolled over the {@link McpTransport}
 * interface instead of depending on an MCP SDK: the surface anon needs
 * in v1 is small, the transport stays testable in-memory (see
 * `testing.ts`), and no extra dependency enters the runtime. The stdio
 * transport ({@link createStdioTransport}) speaks NDJSON to a server
 * subprocess spawned with `Bun.spawn`.
 */

/** JSON-RPC 2.0 message id. Requests minted here use numbers. */
export type JsonRpcId = string | number;

/** A JSON-RPC 2.0 request. */
export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

/** A JSON-RPC 2.0 notification (no id, no response expected). */
export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

/** The `error` object of a JSON-RPC 2.0 error response. */
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/** A JSON-RPC 2.0 response: exactly one of `result` or `error` is meaningful. */
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

/**
 * The byte-agnostic channel an {@link McpClient} talks over. Messages
 * are already-parsed values; framing (NDJSON over stdio, in-memory
 * loopback, ...) is the transport's job.
 */
export interface McpTransport {
  send(message: unknown): void | Promise<void>;
  onMessage(handler: (message: unknown) => void): () => void;
  close(): void | Promise<void>;
}

/** A tool as reported by a server's `tools/list`, sanitized for the registry. */
export interface McpTool {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
}

/** Best-effort fields taken from a server's `initialize` result. */
export interface McpInitializeResult {
  protocolVersion?: string;
  serverInfo?: Readonly<Record<string, unknown>>;
}

/** Raised for JSON-RPC errors from the server and MCP protocol failures. */
export class McpError extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "McpError";
    if (code !== undefined) {
      this.code = code;
    }
  }
}

/** Options for {@link McpClient}. */
export interface McpClientOptions {
  /** Per-request timeout in milliseconds. Default 30000. */
  timeoutMs?: number;
  /** Protocol version offered during `initialize`. Default "2025-03-26". */
  protocolVersion?: string;
  /** Client identity sent during `initialize`. Default anon 0.0.0. */
  clientInfo?: { name: string; version: string };
}

interface PendingEntry {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

const VALID_SCHEMA_TYPES: readonly JsonSchemaType[] = [
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortReason(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason;
  return reason !== undefined ? reason : new McpError("Request aborted");
}

/**
 * Sanitizes an untrusted `inputSchema` value from a server into the
 * {@link JsonSchema} subset this runtime understands. Returns
 * `undefined` when the value is not a plain object. Known facets with
 * the wrong value type are dropped, unknown facets (real servers send
 * extras such as `$schema` or `title`) are ignored, and nested
 * schemas are sanitized recursively.
 */
export function sanitizeJsonSchema(value: unknown): JsonSchema | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const schema: JsonSchema = {};
  if (
    typeof value.type === "string" &&
    (VALID_SCHEMA_TYPES as readonly string[]).includes(value.type)
  ) {
    schema.type = value.type as JsonSchemaType;
  }
  if (typeof value.description === "string") {
    schema.description = value.description;
  }
  if (Array.isArray(value.required)) {
    schema.required = value.required.filter(
      (entry): entry is string => typeof entry === "string",
    );
  }
  if (typeof value.additionalProperties === "boolean") {
    schema.additionalProperties = value.additionalProperties;
  }
  if (isPlainObject(value.properties)) {
    const properties: Record<string, JsonSchema> = {};
    for (const [key, propertySchema] of Object.entries(value.properties)) {
      const sanitized = sanitizeJsonSchema(propertySchema);
      if (sanitized !== undefined) {
        properties[key] = sanitized;
      }
    }
    schema.properties = properties;
  }
  if (value.items !== undefined) {
    const items = sanitizeJsonSchema(value.items);
    if (items !== undefined) {
      schema.items = items;
    }
  }
  if (Array.isArray(value.enum)) {
    schema.enum = [...value.enum];
  }
  return schema;
}

function parseMcpTool(value: unknown, index: number): McpTool {
  if (!isPlainObject(value)) {
    throw new McpError(
      `tools/list: malformed tool entry at index ${index}: expected an object`,
    );
  }
  if (typeof value.name !== "string" || value.name === "") {
    throw new McpError(
      `tools/list: malformed tool entry at index ${index}: expected a non-empty string name`,
    );
  }
  if (!Object.prototype.hasOwnProperty.call(value, "inputSchema")) {
    throw new McpError(
      `tools/list: malformed tool entry at index ${index} ("${value.name}"): missing inputSchema`,
    );
  }
  const inputSchema = sanitizeJsonSchema(value.inputSchema);
  if (inputSchema === undefined) {
    throw new McpError(
      `tools/list: malformed tool entry at index ${index} ("${value.name}"): inputSchema must be an object`,
    );
  }
  return {
    name: value.name,
    ...(typeof value.description === "string"
      ? { description: value.description }
      : {}),
    inputSchema,
  };
}

/**
 * Speaks MCP to one server over an {@link McpTransport}.
 *
 * Requests carry incrementing numeric ids and settle exactly once: a
 * matching response resolves, a JSON-RPC error rejects with
 * {@link McpError}, and the per-request timeout or the caller's
 * `AbortSignal` rejects and cleans up the pending entry. Responses
 * with unknown ids or malformed shapes are ignored. `close()` rejects
 * every pending request, unsubscribes, and closes the transport.
 */
export class McpClient {
  readonly #transport: McpTransport;
  readonly #timeoutMs: number;
  readonly #protocolVersion: string;
  readonly #clientInfo: { name: string; version: string };
  readonly #pending = new Map<JsonRpcId, PendingEntry>();
  #nextId = 0;
  #closed = false;
  readonly #unsubscribe: () => void;

  constructor(transport: McpTransport, options?: McpClientOptions) {
    const timeoutMs = options?.timeoutMs ?? 30000;
    if (
      typeof timeoutMs !== "number" ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs < 0
    ) {
      throw new McpError("McpClient timeoutMs must be a non-negative finite number");
    }
    const protocolVersion = options?.protocolVersion ?? "2025-03-26";
    if (typeof protocolVersion !== "string" || protocolVersion === "") {
      throw new McpError("McpClient protocolVersion must be a non-empty string");
    }
    this.#transport = transport;
    this.#timeoutMs = timeoutMs;
    this.#protocolVersion = protocolVersion;
    this.#clientInfo = {
      name:
        typeof options?.clientInfo?.name === "string" && options.clientInfo.name !== ""
          ? options.clientInfo.name
          : "anon",
      version:
        typeof options?.clientInfo?.version === "string" &&
        options.clientInfo.version !== ""
          ? options.clientInfo.version
          : "0.0.0",
    };
    this.#unsubscribe = transport.onMessage((message) => {
      this.#handleMessage(message);
    });
  }

  /**
   * Sends `initialize` with this client's protocol version, empty
   * capabilities, and client info; checks the result is an object; then
   * sends the `notifications/initialized` notification.
   *
   * @returns the server's `protocolVersion` / `serverInfo` when present
   *   and well-formed.
   * @throws {McpError} on a JSON-RPC error, timeout, abort, closed
   *   client, or a malformed (non-object) result.
   */
  async initialize(): Promise<McpInitializeResult> {
    const result = await this.#request("initialize", {
      protocolVersion: this.#protocolVersion,
      capabilities: {},
      clientInfo: this.#clientInfo,
    });
    if (!isPlainObject(result)) {
      throw new McpError(
        'MCP "initialize" returned a malformed result: expected an object',
      );
    }
    await this.#notify("notifications/initialized");
    return {
      ...(typeof result.protocolVersion === "string"
        ? { protocolVersion: result.protocolVersion }
        : {}),
      ...(isPlainObject(result.serverInfo)
        ? { serverInfo: result.serverInfo }
        : {}),
    };
  }

  /**
   * Lists the server's tools via `tools/list`.
   *
   * @throws {McpError} when the result has no `tools` array, or any
   *   entry is malformed (not an object, no string `name`, or a
   *   missing/non-object `inputSchema`).
   */
  async listTools(): Promise<McpTool[]> {
    const result = await this.#request("tools/list", {});
    if (!isPlainObject(result) || !Array.isArray(result.tools)) {
      throw new McpError(
        'MCP "tools/list" returned a malformed result: expected an object with a tools array',
      );
    }
    return result.tools.map((entry, index) => parseMcpTool(entry, index));
  }

  /**
   * Calls one server tool via `tools/call` and returns the result's
   * `content` when present, otherwise the whole result value.
   *
   * @throws {McpError} on a JSON-RPC error (carrying the server's code
   *   and message), timeout, abort, or closed client.
   */
  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    const result = await this.#request(
      "tools/call",
      { name, arguments: args },
      options,
    );
    if (
      isPlainObject(result) &&
      Object.prototype.hasOwnProperty.call(result, "content")
    ) {
      return result.content;
    }
    return result;
  }

  /**
   * Rejects all pending requests, unsubscribes from the transport, and
   * closes the transport. Idempotent.
   */
  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const entry of [...this.#pending.values()]) {
      entry.reject(new McpError("MCP client closed"));
    }
    this.#pending.clear();
    try {
      this.#unsubscribe();
    } catch {
      // A faulty unsubscribe must not stop the transport from closing.
    }
    await this.#transport.close();
  }

  #handleMessage(message: unknown): void {
    if (!isPlainObject(message)) {
      return;
    }
    if (message.jsonrpc !== undefined && message.jsonrpc !== "2.0") {
      return;
    }
    const id = message.id;
    if (typeof id !== "string" && typeof id !== "number") {
      return;
    }
    const pending = this.#pending.get(id);
    if (pending === undefined) {
      return;
    }
    if (
      Object.prototype.hasOwnProperty.call(message, "error") &&
      message.error !== undefined
    ) {
      const error = message.error;
      if (isPlainObject(error) && typeof error.message === "string") {
        pending.reject(
          new McpError(
            error.message,
            typeof error.code === "number" ? error.code : undefined,
          ),
        );
      }
      return;
    }
    if (Object.prototype.hasOwnProperty.call(message, "result")) {
      pending.resolve(message.result);
    }
  }

  #request(
    method: string,
    params: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(
        new McpError(`MCP client is closed; cannot send "${method}"`),
      );
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(abortReason(signal));
    }
    const id = ++this.#nextId;
    const message: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };
    const timeoutMs = this.#timeoutMs;

    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => {
        finishReject(
          signal !== undefined ? abortReason(signal) : new McpError("Request aborted"),
        );
      };
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        this.#pending.delete(id);
        if (signal !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
      };
      const finishReject = (error: unknown): void => {
        cleanup();
        reject(error);
      };
      const finishResolve = (value: unknown): void => {
        cleanup();
        resolve(value);
      };

      timer = setTimeout(() => {
        finishReject(
          new McpError(`Request "${method}" timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      this.#pending.set(id, { resolve: finishResolve, reject: finishReject });
      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      void Promise.resolve()
        .then(() => {
          if (!this.#pending.has(id)) {
            return undefined;
          }
          return this.#transport.send(message);
        })
        .catch((error: unknown) => {
          finishReject(
            error instanceof McpError
              ? error
              : new McpError(
                  `Failed to send "${method}" request: ${errorMessage(error)}`,
                ),
          );
        });
    });
  }

  async #notify(method: string): Promise<void> {
    if (this.#closed) {
      throw new McpError(`MCP client is closed; cannot send "${method}"`);
    }
    const message: JsonRpcNotification = { jsonrpc: "2.0", method };
    try {
      await this.#transport.send(message);
    } catch (error) {
      throw error instanceof McpError
        ? error
        : new McpError(
            `Failed to send "${method}" notification: ${errorMessage(error)}`,
          );
    }
  }
}

/**
 * Creates a transport to an MCP server subprocess speaking NDJSON over
 * stdio: each message is one JSON line. `send` writes the JSON plus a
 * newline; a background loop reads stdout line by line and dispatches
 * parsed messages (unparseable lines are ignored). `close()` ends
 * stdin and kills the process.
 *
 * `options.env` is merged over `process.env`. The server's stderr is
 * inherited, so its diagnostics reach anon's own stderr.
 *
 * @throws {McpError} when `command` is empty or the process cannot start.
 */
export function createStdioTransport(
  command: readonly string[],
  options?: { cwd?: string; env?: Record<string, string> },
): McpTransport {
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((part) => typeof part !== "string" || part === "")
  ) {
    throw new McpError("createStdioTransport requires a non-empty command");
  }

  let env: Record<string, string> | undefined;
  if (options?.env !== undefined) {
    env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    Object.assign(env, options.env);
  }

  let proc: Bun.Subprocess<"pipe", "pipe", "inherit">;
  try {
    proc = Bun.spawn([...command], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(env !== undefined ? { env } : {}),
    });
  } catch (error) {
    throw new McpError(
      `Failed to start MCP server "${command[0]}": ${errorMessage(error)}`,
    );
  }

  const handlers = new Set<(message: unknown) => void>();
  let closed = false;

  const dispatch = (message: unknown): void => {
    for (const handler of [...handlers]) {
      try {
        handler(message);
      } catch {
        // A faulty handler must not kill the read loop.
      }
    }
  };

  const dispatchLine = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed === "") {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    dispatch(parsed);
  };

  void (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          dispatchLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim() !== "") {
        dispatchLine(buffer);
      }
    } catch {
      // The stream errored (process exited or was killed): nothing
      // more will be delivered on this transport.
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // The reader was already released; nothing to clean up.
      }
    }
  })();

  return {
    async send(message: unknown): Promise<void> {
      if (closed) {
        throw new McpError("MCP stdio transport is closed");
      }
      const serialized: unknown = JSON.stringify(message);
      if (typeof serialized !== "string") {
        throw new McpError("Cannot send a non-JSON-serializable MCP message");
      }
      await proc.stdin.write(`${serialized}\n`);
      await proc.stdin.flush();
    },
    onMessage(handler: (message: unknown) => void): () => void {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      handlers.clear();
      try {
        void Promise.resolve(proc.stdin.end()).catch(() => undefined);
      } catch {
        // Stdin is already gone; killing the process below is enough.
      }
      try {
        proc.kill();
      } catch {
        // The process already exited.
      }
    },
  };
}

/**
 * Lists the client's tools and registers each one in `registry` with a
 * handler that delegates to `client.callTool(name, args, { signal })`.
 *
 * @returns the registered tool names, in list order.
 * @throws whatever `listTools` throws, and {@link ToolRegistryError}
 *   from the registry when a name collides with an existing tool
 *   (tools registered before the collision stay registered).
 */
export async function registerMcpTools(
  registry: ToolRegistry,
  client: McpClient,
): Promise<string[]> {
  const tools = await client.listTools();
  const names: string[] = [];
  for (const tool of tools) {
    registry.registerTool(
      {
        name: tool.name,
        ...(tool.description !== undefined
          ? { description: tool.description }
          : {}),
        inputSchema: tool.inputSchema,
      },
      (args, context) =>
        client.callTool(
          tool.name,
          args,
          context.signal !== undefined ? { signal: context.signal } : {},
        ),
    );
    names.push(tool.name);
  }
  return names;
}
