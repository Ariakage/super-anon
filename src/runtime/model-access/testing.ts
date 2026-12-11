import type {
  ModelClient,
  ModelEndpoint,
  ModelEvent,
  ModelRequest,
} from "./types.ts";

/**
 * A model client double driven by a handler. The handler receives the
 * endpoint and request and returns either a fixed list of events or an
 * async iterable producing them.
 */
export function createFakeModelClient(
  handler: (
    endpoint: ModelEndpoint,
    request: ModelRequest,
  ) => AsyncIterable<ModelEvent> | readonly ModelEvent[],
): ModelClient {
  return {
    async *stream(
      endpoint: ModelEndpoint,
      request: ModelRequest,
    ): AsyncGenerator<ModelEvent> {
      const result = handler(endpoint, request);
      if (Array.isArray(result)) {
        yield* result;
      } else {
        yield* result;
      }
    },
  };
}

/** A model client double that always yields the same events. */
export function staticModelClient(
  events: readonly ModelEvent[],
): ModelClient {
  return createFakeModelClient(() => events);
}

/**
 * Build a Response whose body streams each payload as one SSE `data:`
 * line followed by a blank line. Used by tests with injected fake fetch.
 */
export function sseResponse(payloads: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const payload of payloads) {
        controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}
