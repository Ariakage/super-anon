import {
  streamAnthropicMessages,
  streamGemini,
  streamOpenAiChat,
  streamOpenAiResponses,
  type ModelAdapter,
} from "./adapters.ts";
import {
  ModelAccessError,
  type ModelAccessOptions,
  type ModelClient,
  type ModelEndpoint,
  type ModelEvent,
  type ModelRequest,
} from "./types.ts";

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

/**
 * Create the HTTP model client. Dispatches on `endpoint.protocol` to the
 * matching adapter. Cancellation and timeouts are handled in this one
 * place: the caller's signal and an optional timeout are combined into a
 * single signal passed to fetch; a timeout abort surfaces as kind
 * "timeout" and a caller abort as kind "aborted".
 */
export function createHttpModelClient(
  fetchFn: typeof fetch = fetch,
): ModelClient {
  const adapters: Readonly<Record<ModelEndpoint["protocol"], ModelAdapter>> = {
    "openai-chat": streamOpenAiChat,
    "openai-responses": streamOpenAiResponses,
    "anthropic-messages": streamAnthropicMessages,
    gemini: streamGemini,
  };

  return {
    async *stream(
      endpoint: ModelEndpoint,
      request: ModelRequest,
      options?: ModelAccessOptions,
    ): AsyncGenerator<ModelEvent> {
      const timeoutMs = options?.timeoutMs;
      if (
        timeoutMs !== undefined &&
        (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0)
      ) {
        throw new ModelAccessError(
          "invalid_request",
          "timeoutMs must be a non-negative finite number",
        );
      }
      const adapter: ModelAdapter | undefined = adapters[endpoint.protocol];
      if (adapter === undefined) {
        throw new ModelAccessError(
          "invalid_request",
          `unsupported model protocol: ${String(endpoint.protocol)}`,
        );
      }

      const controller = new AbortController();
      let timedOut = false;
      const callerSignal = options?.signal;
      const onCallerAbort = (): void => {
        controller.abort(callerSignal?.reason);
      };
      if (callerSignal !== undefined) {
        if (callerSignal.aborted) {
          controller.abort(callerSignal.reason);
        } else {
          callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`model request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }

      try {
        if (controller.signal.aborted) {
          // Already aborted before dispatch: do not call fetch at all.
          throw controller.signal.reason ?? new Error("model request aborted");
        }
        yield* adapter(endpoint, request, fetchFn, controller.signal);
      } catch (error) {
        if (timedOut) {
          throw new ModelAccessError(
            "timeout",
            `model request timed out after ${timeoutMs}ms`,
            { cause: error },
          );
        }
        if (error instanceof ModelAccessError && error.kind !== "aborted") {
          throw error;
        }
        if (
          callerSignal?.aborted === true ||
          controller.signal.aborted ||
          isAbortError(error) ||
          (error instanceof ModelAccessError && error.kind === "aborted")
        ) {
          throw new ModelAccessError(
            "aborted",
            `model request aborted${errorMessage(error) !== "" ? `: ${errorMessage(error)}` : ""}`,
            { cause: error },
          );
        }
        if (error instanceof ModelAccessError) throw error;
        throw new ModelAccessError(
          "network",
          `network error while streaming model response: ${errorMessage(error)}`,
          { cause: error },
        );
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        if (callerSignal !== undefined) {
          callerSignal.removeEventListener("abort", onCallerAbort);
        }
      }
    },
  };
}
