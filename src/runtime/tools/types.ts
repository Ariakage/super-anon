/**
 * Shared types for the tool runtime (V1-03).
 *
 * A tool is described to the model by a {@link ToolDefinition} and run
 * locally by a {@link ToolHandler} registered under the same name. Calls
 * arrive as {@link ToolCall} values (typically model output, so
 * untrusted) and always produce a {@link ToolResult}: tool-level failures
 * are reported in the result instead of thrown, so the Router loop can
 * feed the failure back to the model and continue.
 */

/** The JSON types a {@link JsonSchema} can constrain. */
export type JsonSchemaType =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "array"
  | "null";

/**
 * The subset of JSON Schema this runtime validates. It intentionally
 * covers only the facets tool argument schemas need: value type,
 * object properties (with `required` and `additionalProperties: false`),
 * array `items`, and `enum`. Unknown facets on schemas received from
 * external sources (such as MCP servers) are ignored when the schema is
 * sanitized, see `sanitizeJsonSchema` in `mcp.ts`.
 */
export interface JsonSchema {
  type?: JsonSchemaType;
  properties?: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  enum?: readonly unknown[];
  description?: string;
}

/** What the model (or another caller) sees about a tool. */
export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
}

/**
 * Runs one validated tool call. `args` has already been checked against
 * the tool's `inputSchema`; `signal` carries caller cancellation so a
 * handler can stop in-flight work. The returned value becomes the
 * `content` of a successful {@link ToolResult}.
 */
export type ToolHandler = (
  args: Readonly<Record<string, unknown>>,
  context: { signal?: AbortSignal },
) => Promise<unknown> | unknown;

/** A single request to run a tool, as produced by a model. */
export interface ToolCall {
  /** Correlation id echoed back on the result, when the caller has one. */
  id?: string;
  name: string;
  /**
   * Tool arguments. Untrusted: validated against the tool's schema
   * before the handler runs. `undefined` is treated as `{}`.
   */
  arguments?: unknown;
}

/**
 * The outcome of a tool call. `ok: false` carries a human-readable
 * `error` (unknown tool, invalid arguments, abort, or the handler's own
 * failure message) so execution never throws for tool-level failures.
 */
export type ToolResult =
  | { ok: true; callId?: string; name: string; content: unknown }
  | { ok: false; callId?: string; name: string; error: string };
