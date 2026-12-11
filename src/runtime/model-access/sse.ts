import { ModelAccessError } from "./types.ts";

/**
 * Parse a Server-Sent Events response body into `data:` payloads.
 *
 * Handles chunks that split lines (or multi-byte characters) mid-way,
 * ignores comment lines and non-`data:` fields (`event:`, `id:`, ...),
 * and dispatches an event on each blank line. A trailing event without a
 * final blank line is dispatched at end of stream. Callers handle their
 * own terminators (for example OpenAI's `[DONE]` sentinel).
 */
export async function* parseSseData(
  response: Response,
): AsyncGenerator<string> {
  if (response.body === null) {
    throw new ModelAccessError("invalid_response", "SSE response has no body");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const dispatch = (): string | undefined => {
    if (dataLines.length === 0) return undefined;
    const payload = dataLines.join("\n");
    dataLines = [];
    return payload;
  };

  const processLine = (rawLine: string): string | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      return dispatch();
    }
    if (line.startsWith(":")) {
      return undefined; // Comment line.
    }
    if (line.startsWith("data:")) {
      let value = line.slice("data:".length);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
      dataLines.push(value);
    }
    // All other fields (event:, id:, retry:, ...) are ignored.
    return undefined;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined && value.byteLength > 0) {
        buffer += decoder.decode(value, { stream: true });
      }
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const payload = processLine(line);
        if (payload !== undefined) {
          yield payload;
        }
        newlineIndex = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const payload = processLine(buffer);
      if (payload !== undefined) {
        yield payload;
      }
    }
    const finalPayload = dispatch();
    if (finalPayload !== undefined) {
      yield finalPayload;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The stream is already closed or errored; nothing left to release.
    }
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
}
