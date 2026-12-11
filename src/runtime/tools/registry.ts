import { isPlainObject, validateAgainstSchema } from "./schema.ts";
import type { ToolCall, ToolDefinition, ToolHandler, ToolResult } from "./types.ts";

/** Raised for registry misuse, such as registering a duplicate tool name. */
export class ToolRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolRegistryError";
  }
}

interface RegisteredTool {
  definition: ToolDefinition;
  handler: ToolHandler;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function success(call: ToolCall, content: unknown): ToolResult {
  return call.id !== undefined
    ? { ok: true, callId: call.id, name: call.name, content }
    : { ok: true, name: call.name, content };
}

function failure(call: ToolCall, error: string): ToolResult {
  return call.id !== undefined
    ? { ok: false, callId: call.id, name: call.name, error }
    : { ok: false, name: call.name, error };
}

/**
 * The set of tools a session can run, keyed by name.
 *
 * Execution never throws for tool-level failures: unknown tools,
 * invalid arguments, aborts, and handler errors all come back as
 * `ok: false` results so the Router loop can feed them to the model
 * and keep going. Only registry misuse (duplicate or invalid
 * registration) throws, via {@link ToolRegistryError}.
 */
export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>();

  /**
   * Registers `handler` under `definition.name`.
   *
   * @throws {ToolRegistryError} when the name is empty or already
   *   registered, the definition has no object `inputSchema`, or the
   *   handler is not a function.
   */
  registerTool(definition: ToolDefinition, handler: ToolHandler): void {
    if (!isPlainObject(definition) || typeof definition.name !== "string" || definition.name === "") {
      throw new ToolRegistryError("Tool definition must have a non-empty string name");
    }
    if (!isPlainObject(definition.inputSchema)) {
      throw new ToolRegistryError(
        `Tool "${definition.name}" must have an object inputSchema`,
      );
    }
    if (typeof handler !== "function") {
      throw new ToolRegistryError(`Tool "${definition.name}" handler must be a function`);
    }
    if (this.#tools.has(definition.name)) {
      throw new ToolRegistryError(`Duplicate tool registration: "${definition.name}"`);
    }
    this.#tools.set(definition.name, { definition, handler });
  }

  /** Whether a tool is registered under `name`. */
  has(name: string): boolean {
    return this.#tools.has(name);
  }

  /**
   * The definition registered under `name`, or `undefined`. Handlers
   * are intentionally not exposed here; run tools through
   * {@link ToolRegistry.executeTool} so validation and error capture
   * always apply.
   */
  get(name: string): ToolDefinition | undefined {
    return this.#tools.get(name)?.definition;
  }

  /** Definitions of all registered tools, in registration order. */
  listDefinitions(): ToolDefinition[] {
    return [...this.#tools.values()].map((tool) => tool.definition);
  }

  /**
   * Runs one tool call and reports the outcome as a {@link ToolResult};
   * this never throws for tool-level failures.
   *
   * Checks, in order: a pre-aborted `signal` fails immediately;
   * unknown tools fail; `arguments` defaults to `{}` when undefined and
   * must otherwise be a plain object; arguments must satisfy the
   * tool's `inputSchema` (all issues are joined into the error). The
   * validated arguments and the signal are then passed to the handler,
   * and any handler throw becomes the result's `error`.
   */
  async executeTool(
    call: ToolCall,
    options?: { signal?: AbortSignal },
  ): Promise<ToolResult> {
    const signal = options?.signal;

    if (signal?.aborted) {
      return failure(call, `Execution aborted before tool "${call.name}" ran`);
    }

    const tool = this.#tools.get(call.name);
    if (tool === undefined) {
      return failure(call, `Unknown tool: "${call.name}"`);
    }

    const args = call.arguments === undefined ? {} : call.arguments;
    if (!isPlainObject(args)) {
      return failure(
        call,
        `Invalid arguments for tool "${call.name}": expected an object, got ${
          args === null ? "null" : Array.isArray(args) ? "array" : typeof args
        }`,
      );
    }

    const issues = validateAgainstSchema(args, tool.definition.inputSchema);
    if (issues.length > 0) {
      return failure(
        call,
        `Invalid arguments for tool "${call.name}": ${issues.join("; ")}`,
      );
    }

    try {
      const content = await tool.handler(
        args,
        signal !== undefined ? { signal } : {},
      );
      return success(call, content);
    } catch (error) {
      return failure(call, errorMessage(error));
    }
  }
}

/**
 * Standalone form of `ToolRegistry.prototype.executeTool`, for callers
 * that hold a registry but prefer a free function.
 */
export function executeTool(
  registry: ToolRegistry,
  call: ToolCall,
  options?: { signal?: AbortSignal },
): Promise<ToolResult> {
  return registry.executeTool(call, options);
}
