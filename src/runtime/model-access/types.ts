/**
 * Shared types for the model access layer (0009): one streaming interface
 * over the four provider protocols, with generic endpoints and no vendor
 * presets.
 */

export type ModelProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "gemini";

/** A generic provider endpoint: base URL, API key, and the protocol it speaks. */
export interface ModelEndpoint {
  baseUrl: string;
  apiKey: string;
  protocol: ModelProtocol;
}

export type ModelMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "tool"; toolCallId: string; content: string };

export interface ToolSpec {
  name: string;
  description?: string;
  parameters: Readonly<Record<string, unknown>>;
}

export interface ModelRequest {
  model: string;
  system?: string;
  messages: readonly ModelMessage[];
  tools?: readonly ToolSpec[];
  maxOutputTokens?: number;
  temperature?: number;
}

export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export type ModelEvent =
  | { type: "text_delta"; text: string }
  | {
      type: "tool_call";
      call: { id: string; name: string; arguments: unknown };
    }
  | { type: "done"; finishReason: string; usage?: ModelUsage };

export interface ModelAccessOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ModelClient {
  stream(
    endpoint: ModelEndpoint,
    request: ModelRequest,
    options?: ModelAccessOptions,
  ): AsyncIterable<ModelEvent>;
}

export type ModelAccessErrorKind =
  | "http"
  | "timeout"
  | "aborted"
  | "invalid_response"
  | "invalid_request"
  | "network";

/** Every failure raised by the model access layer is one of these kinds. */
export class ModelAccessError extends Error {
  readonly kind: ModelAccessErrorKind;
  readonly status?: number;

  constructor(
    kind: ModelAccessErrorKind,
    message: string,
    options?: { status?: number; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ModelAccessError";
    this.kind = kind;
    if (options?.status !== undefined) {
      this.status = options.status;
    }
  }
}
