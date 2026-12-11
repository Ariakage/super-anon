import type { JsonRpcId, McpTransport } from "./mcp.ts";
import { isPlainObject } from "./schema.ts";

/**
 * In-memory loopback MCP pair for tests (and future doubles).
 *
 * The `handler` plays the server: it receives `(method, params)` for
 * every client request and its return value (async handlers allowed)
 * becomes the JSON-RPC `result`. Throwing a `{ code, message }`-shaped
 * object produces a JSON-RPC error with that code and message; throwing
 * an `Error` produces code -32603 with the error's message.
 *
 * Notifications from the client are recorded in `notifications` and
 * also offered to `handler` (its result is ignored and its errors are
 * swallowed, since notifications have no reply channel), so a fake
 * server can observe e.g. `notifications/initialized`. Delivery to the
 * peer side is asynchronous (microtask), like a real transport.
 */
export interface LoopbackMcpTransports {
  /** The end handed to `McpClient`. */
  clientTransport: McpTransport;
  /** The fake-server end; subscribe with `onMessage` to observe raw messages. */
  serverTransport: McpTransport;
  /** Every notification message sent by the client, in arrival order. */
  notifications: readonly unknown[];
}

type LoopbackHandler = (
  method: string,
  params: unknown,
) => unknown | Promise<unknown>;

function errorCode(error: unknown): number {
  if (isPlainObject(error) && typeof error.code === "number") {
    return error.code;
  }
  return -32603;
}

function errorText(error: unknown): string {
  if (isPlainObject(error) && typeof error.message === "string") {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Creates a wired-in-memory client/server transport pair; see {@link LoopbackMcpTransports}. */
export function createLoopbackMcpTransport(
  handler: LoopbackHandler,
): LoopbackMcpTransports {
  const clientHandlers = new Set<(message: unknown) => void>();
  const serverHandlers = new Set<(message: unknown) => void>();
  const notifications: unknown[] = [];
  let clientClosed = false;
  let serverClosed = false;

  const deliverToClient = (message: unknown): void => {
    for (const subscriber of [...clientHandlers]) {
      subscriber(message);
    }
  };

  const invokeHandler = async (
    method: string,
    params: unknown,
  ): Promise<unknown> => handler(method, params);

  const handleServerMessage = (message: unknown): void => {
    // Subscribers on the server end observe every raw client message.
    for (const subscriber of [...serverHandlers]) {
      subscriber(message);
    }
    if (!isPlainObject(message) || typeof message.method !== "string") {
      return;
    }
    const method = message.method;
    const params = message.params;
    const id = message.id;
    if (typeof id !== "string" && typeof id !== "number") {
      // Notification: record it, offer it to the handler, never reply.
      notifications.push(message);
      void invokeHandler(method, params).catch(() => undefined);
      return;
    }
    const requestId: JsonRpcId = id;
    void (async () => {
      let reply: unknown;
      try {
        const result = await invokeHandler(method, params);
        reply = { jsonrpc: "2.0", id: requestId, result };
      } catch (error) {
        reply = {
          jsonrpc: "2.0",
          id: requestId,
          error: { code: errorCode(error), message: errorText(error) },
        };
      }
      queueMicrotask(() => {
        deliverToClient(reply);
      });
    })();
  };

  const clientTransport: McpTransport = {
    send(message: unknown): void {
      if (clientClosed) {
        return;
      }
      queueMicrotask(() => {
        handleServerMessage(message);
      });
    },
    onMessage(handlerFn: (message: unknown) => void): () => void {
      clientHandlers.add(handlerFn);
      return () => {
        clientHandlers.delete(handlerFn);
      };
    },
    close(): void {
      clientClosed = true;
      clientHandlers.clear();
    },
  };

  const serverTransport: McpTransport = {
    send(message: unknown): void {
      if (serverClosed) {
        return;
      }
      queueMicrotask(() => {
        deliverToClient(message);
      });
    },
    onMessage(handlerFn: (message: unknown) => void): () => void {
      serverHandlers.add(handlerFn);
      return () => {
        serverHandlers.delete(handlerFn);
      };
    },
    close(): void {
      serverClosed = true;
      serverHandlers.clear();
    },
  };

  return { clientTransport, serverTransport, notifications };
}
