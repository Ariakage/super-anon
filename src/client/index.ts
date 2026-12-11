import { treaty, type Treaty } from "@elysiajs/eden";
import { isProtocolEvent } from "../protocol/index.ts";
import type {
  AnonSettings,
  CancelSessionResponse,
  ChannelsConfigWire,
  ChannelsStatusWire,
  CreateSessionRequest,
  CreateSessionResponse,
  GetSessionStateResponse,
  ListSessionsResponse,
  ModelEntry,
  ProtocolError,
  ProtocolEvent,
  SendMessageRequest,
  SendMessageResponse,
} from "../protocol/index.ts";
import type { SessionApp } from "../server/app.ts";

/**
 * Session API client for the resident local service (0012), usable in Bun
 * and in browsers (0013): runtime imports are `src/protocol/` plus Eden
 * Treaty; the server app is referenced type-only (0018 exemption) so
 * Treaty calls are typed end-to-end against the Elysia routes. HTTP
 * goes through Treaty; `subscribeEvents` keeps a manual WebSocket (see
 * its doc comment), and `exportMemoryMarkdown` keeps a manual fetch
 * because Treaty's response handling is JSON/stream-oriented.
 * The standard `fetch` and `WebSocket` globals remain injectable for tests.
 *
 * Wire contract (the server in V1-15 must implement exactly this):
 * - Base URL such as `http://127.0.0.1:PORT`; a trailing slash is stripped.
 * - Every HTTP request carries `Authorization: Bearer <token>`.
 * - `POST   /sessions`                     body CreateSessionRequest  -> CreateSessionResponse
 * - `GET    /sessions`                                          -> ListSessionsResponse
 * - `POST   /sessions/:id/messages`        body SendMessageRequest    -> SendMessageResponse
 * - `POST   /sessions/:id/cancel`          (no body)                 -> CancelSessionResponse
 * - `GET    /sessions/:id`                                         -> GetSessionStateResponse
 * - `GET    /admin/settings`                                       -> `{ settings, path }`
 * - `PUT    /admin/settings`                body AnonSettings      -> `{ settings }`
 * - `GET    /admin/models`                                         -> `{ models, reachableModelIds, path }`
 * - `PUT    /admin/models/:id`              body ModelEntry        -> ModelEntry
 * - `DELETE /admin/models/:id`                                     -> `{ deleted }`
 * - `GET    /admin/memory[?scopeKind=&scopeId=]`                    -> `{ memories }`
 * - `DELETE /admin/memory/:id`                                     -> `{ deleted }`
 * - `GET    /admin/memory.md[?scopeKind=&scopeId=]`                 -> Markdown text
 * - `GET    /admin/channels`                                       -> `{ status, path }` (secret-free)
 * - `PUT    /admin/channels`                body ChannelsConfigWire -> `{ status }`
 * - `WS     /sessions/:id/events?token=<token>` (token URL-encoded) streams
 *   ProtocolEvent JSON messages; the base URL scheme maps http->ws,
 *   https->wss (ws/wss bases are kept as-is).
 * - Errors are `ProtocolError` bodies (`{ error: { code, message } }`).
 * Session ids in paths are `encodeURIComponent`-encoded.
 */

/** Message event delivered to a {@link MinimalWebSocket} `"message"` listener. */
export interface MinimalWebSocketMessageEvent {
  data: unknown;
}

/** Alias emphasizing the locally defined message shape. */
export type WebSocketMessageEventLike = MinimalWebSocketMessageEvent;

/** Error event delivered to a {@link MinimalWebSocket} `"error"` listener. */
export interface MinimalWebSocketErrorEvent {
  message?: string;
  error?: unknown;
}

/** Close event delivered to a {@link MinimalWebSocket} `"close"` listener. */
export interface MinimalWebSocketCloseEvent {
  code?: number;
  reason?: string;
}

export type MinimalWebSocketEventType = "message" | "error" | "close";

/**
 * The smallest WebSocket surface the client needs. The per-type listener
 * shapes are deliberately minimal (`{ data: unknown }` for messages) so
 * the global `WebSocket` — whose message/error/close events carry at
 * least these fields — is structurally assignable to this interface,
 * while the client still validates message payloads at runtime.
 */
export interface MinimalWebSocket {
  addEventListener(
    type: "message",
    listener: (event: MinimalWebSocketMessageEvent) => void,
  ): void;
  addEventListener(
    type: "error",
    listener: (event: MinimalWebSocketErrorEvent) => void,
  ): void;
  addEventListener(
    type: "close",
    listener: (event: MinimalWebSocketCloseEvent) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: MinimalWebSocketMessageEvent) => void,
  ): void;
  removeEventListener(
    type: "error",
    listener: (event: MinimalWebSocketErrorEvent) => void,
  ): void;
  removeEventListener(
    type: "close",
    listener: (event: MinimalWebSocketCloseEvent) => void,
  ): void;
  close(): void;
}

/** One long-term memory record as returned by the admin memory routes. */
export interface MemoryRecordWire {
  id: string;
  scopeKind: string;
  scopeId: string;
  sessionId?: string;
  role: string;
  content: string;
  createdAt: string;
  updatedAt: string;
  lastAccessedAt?: string;
  accessCount: number;
}

export interface SessionClientOptions {
  /** Base URL of the local service, e.g. `http://127.0.0.1:PORT`. */
  baseUrl: string;
  /** Per-start service token; sent as a Bearer token / `token` query value. */
  token: string;
  /** Injectable fetch implementation; defaults to the global `fetch`. */
  fetchFn?: typeof fetch;
  /** Injectable WebSocket factory; defaults to the global `WebSocket`. */
  webSocketFactory?: (url: string) => MinimalWebSocket;
}

export interface SubscribeEventsOptions {
  /** Receives socket errors and invalid messages; never throws into the socket. */
  onError?: (error: unknown) => void;
  /** Aborting this signal unsubscribes. */
  signal?: AbortSignal;
  /**
   * When true, the server replays the session's stored events (in
   * sequence order) right after the socket opens, before live events.
   */
  replay?: boolean;
}

export interface SessionEventSubscription {
  /**
   * Removes listeners, closes the socket, and resolves once the socket is
   * closed (immediately if it already is). Idempotent.
   */
  unsubscribe(): Promise<void>;
}

/** Error thrown by {@link SessionClient} for HTTP, network, and validation failures. */
export class SessionClientError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(
    message: string,
    options?: { status?: number; code?: string; cause?: unknown },
  ) {
    if (options?.cause !== undefined) {
      super(message, { cause: options.cause });
    } else {
      super(message);
    }
    this.name = "SessionClientError";
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.code !== undefined) {
      this.code = options.code;
    }
  }
}

const HTTP_ERROR_EXCERPT_CHARS = 500;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function parseProtocolError(text: string): ProtocolError | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) {
    return undefined;
  }
  const error: unknown = parsed["error"];
  if (!isPlainRecord(error)) {
    return undefined;
  }
  const code: unknown = error["code"];
  const message: unknown = error["message"];
  if (typeof code !== "string" || code.length === 0 || typeof message !== "string") {
    return undefined;
  }
  return { error: { code, message } };
}

/** Protocol-error extraction from an already-parsed Treaty error value. */
function protocolErrorFromValue(value: unknown): ProtocolError | undefined {
  if (typeof value === "string") {
    return parseProtocolError(value);
  }
  try {
    return parseProtocolError(JSON.stringify(value) ?? "");
  } catch {
    return undefined;
  }
}

function toMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.length > 0
  ) {
    return error.message;
  }
  return String(error);
}

/**
 * HTTP and WebSocket client for the Session API. Methods validate their
 * inputs, preserve fetch failures as {@link SessionClientError} causes,
 * and validate success bodies only shallowly (a parsed JSON object);
 * callers still receive the protocol-typed response. HTTP methods are
 * Eden Treaty calls against the server app type; Treaty creation
 * failures surface through its `{ error }` channel and are mapped by
 * `#invoke` onto the same {@link SessionClientError} shapes the manual
 * fetch client produced.
 */
export class SessionClient {
  readonly #baseUrl: string;
  readonly #token: string;
  readonly #fetchFn: typeof fetch;
  readonly #webSocketFactory: (url: string) => MinimalWebSocket;
  readonly #api: Treaty.Create<SessionApp>;

  constructor(options: SessionClientOptions) {
    if (
      options === null ||
      typeof options !== "object" ||
      typeof options.baseUrl !== "string" ||
      options.baseUrl.trim().length === 0
    ) {
      throw new TypeError("SessionClient requires a non-empty baseUrl");
    }
    if (typeof options.token !== "string" || options.token.trim().length === 0) {
      throw new TypeError("SessionClient requires a non-empty token");
    }
    this.#baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#token = options.token;
    // Bind the global fetch instead of storing it detached: browsers
    // throw "Illegal invocation" when window.fetch is called as a
    // method of anything else (e.g. `this.#fetchFn(...)`).
    this.#fetchFn = options.fetchFn ?? fetch.bind(globalThis);
    this.#webSocketFactory =
      options.webSocketFactory ?? ((url: string): MinimalWebSocket => new WebSocket(url));
    this.#api = treaty<SessionApp>(this.#baseUrl, {
      // Route every Treaty request through the injected (or bound
      // global) fetch so tests and the browser receiver-binding stay
      // exactly as they were with the manual fetch client. The cast
      // follows Bun's own guidance for fetch-shaped functions without
      // `fetch.preconnect` (Treaty only ever calls (url, init)).
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) =>
        this.#fetchFn(input, init)) as typeof fetch,
      headers: { Authorization: `Bearer ${this.#token}` },
      // Dates must stay strings on the wire types (the protocol
      // timestamps are ISO strings, not Date instances).
      parseDate: false,
    });
  }

  async createSession(request?: CreateSessionRequest): Promise<CreateSessionResponse> {
    return this.#invoke<CreateSessionResponse>(
      this.#api.sessions.post(request ?? {}),
    );
  }

  async listSessions(): Promise<ListSessionsResponse> {
    return this.#invoke<ListSessionsResponse>(this.#api.sessions.get());
  }

  async sendMessage(
    sessionId: string,
    request: SendMessageRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SendMessageResponse> {
    // Treaty inserts path params verbatim, so the id is pre-encoded
    // here (encodeSessionId also keeps the non-empty validation).
    return this.#invoke<SendMessageResponse>(
      this.#api
        .sessions({ id: encodeSessionId(sessionId) })
        .messages.post(
          request,
          options?.signal !== undefined
            ? { fetch: { signal: options.signal } }
            : undefined,
        ),
    );
  }

  async cancelSession(sessionId: string): Promise<CancelSessionResponse> {
    return this.#invoke<CancelSessionResponse>(
      this.#api.sessions({ id: encodeSessionId(sessionId) }).cancel.post(),
    );
  }

  async getSessionState(sessionId: string): Promise<GetSessionStateResponse> {
    return this.#invoke<GetSessionStateResponse>(
      this.#api.sessions({ id: encodeSessionId(sessionId) }).get(),
    );
  }

  /** Current user settings (Router model, efforts) and where they live. */
  async getSettings(): Promise<{ settings: AnonSettings; path: string }> {
    return this.#invoke(this.#api.admin.settings.get());
  }

  /** Replace user settings (validated server-side); applies to the next run. */
  async saveSettings(
    settings: AnonSettings,
  ): Promise<{ settings: AnonSettings }> {
    return this.#invoke(this.#api.admin.settings.put(settings));
  }

  /** Model registry entries plus the reachable model ids from live configs. */
  async listModels(): Promise<{
    models: readonly ModelEntry[];
    reachableModelIds: readonly string[];
    path: string;
  }> {
    return this.#invoke(this.#api.admin.models.get());
  }

  /** Create or replace one registry entry by model id. */
  async upsertModel(entry: ModelEntry): Promise<ModelEntry> {
    // Rebuild the body field by field with tags copied into a mutable
    // array: the protocol type is readonly, while Treaty's
    // schema-derived body type is mutable.
    const body = {
      id: entry.id,
      ...(entry.benchmarks !== undefined ? { benchmarks: entry.benchmarks } : {}),
      ...(entry.cost !== undefined ? { cost: entry.cost } : {}),
      ...(entry.latency !== undefined ? { latency: entry.latency } : {}),
      ...(entry.tags !== undefined ? { tags: [...entry.tags] } : {}),
      ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
    };
    return this.#invoke<ModelEntry>(
      this.#api.admin.models({ id: encodeURIComponent(entry.id) }).put(body),
    );
  }

  /** Remove one registry entry by model id. */
  async deleteModel(id: string): Promise<{ deleted: boolean }> {
    return this.#invoke(
      this.#api.admin.models({ id: encodeURIComponent(id) }).delete(),
    );
  }

  /** List long-term memories, optionally filtered to one scope. */
  async listMemory(
    scope?: { kind: string; id: string },
  ): Promise<{ memories: readonly MemoryRecordWire[] }> {
    return this.#invoke(
      scope === undefined
        ? this.#api.admin.memory.get()
        : this.#api.admin.memory.get({
            query: { scopeKind: scope.kind, scopeId: scope.id },
          }),
    );
  }

  /** Remove one long-term memory by id. */
  async deleteMemory(id: string): Promise<{ deleted: boolean }> {
    return this.#invoke(
      this.#api.admin.memory({ id: encodeURIComponent(id) }).delete(),
    );
  }

  /** Secret-free channel status (configured flags + allowlists) and config path. */
  async getChannels(): Promise<{ status: ChannelsStatusWire; path: string }> {
    return this.#invoke(this.#api.admin.channels.get());
  }

  /**
   * Replace channels config (validated server-side, saved 0600).
   * Empty secret fields keep the previously saved secrets; omitted
   * sections are removed. Applies when `anon channels` next starts.
   */
  async saveChannels(
    config: ChannelsConfigWire,
  ): Promise<{ status: ChannelsStatusWire }> {
    const body: Record<string, unknown> = {};
    if (config.telegram !== undefined) {
      body["telegram"] = {
        botToken: config.telegram.botToken,
        ...(config.telegram.allowChatIds !== undefined
          ? { allowChatIds: [...config.telegram.allowChatIds] }
          : {}),
        ...(config.telegram.allowUserIds !== undefined
          ? { allowUserIds: [...config.telegram.allowUserIds] }
          : {}),
      };
    }
    if (config.lark !== undefined) {
      body["lark"] = {
        appId: config.lark.appId,
        appSecret: config.lark.appSecret,
        ...(config.lark.region !== undefined ? { region: config.lark.region } : {}),
        ...(config.lark.allowChatIds !== undefined
          ? { allowChatIds: [...config.lark.allowChatIds] }
          : {}),
        ...(config.lark.allowUserIds !== undefined
          ? { allowUserIds: [...config.lark.allowUserIds] }
          : {}),
      };
    }
    return this.#invoke(this.#api.admin.channels.put(body));
  }

  /**
   * Export long-term memories as Markdown, optionally for one scope.
   * Stays a manual fetch: Treaty's response handling is built around
   * JSON/stream bodies, while this route returns a plain text document.
   */
  async exportMemoryMarkdown(scope?: { kind: string; id: string }): Promise<string> {
    return this.#requestText(`/admin/memory.md${memoryScopeQuery(scope)}`, {
      method: "GET",
    });
  }

  /**
   * Opens the events WebSocket for a session. Valid `ProtocolEvent`
   * messages go to `onEvent`; invalid JSON, schema-invalid events, and
   * socket errors go to `options.onError` (when given) and are skipped —
   * the handler never throws back into the socket.
   *
   * Deliberately not Eden Treaty's WS client: `EdenWS` hardcodes the
   * global `WebSocket` constructor (no factory injection, which this
   * client's public options and tests rely on), parses frames itself
   * instead of leaving invalid-payload routing to `onError`, and its
   * `close()` returns the wrapper rather than a promise tied to the
   * socket's close event. The manual implementation preserves the
   * established semantics (replay query, abort signal, idempotent
   * unsubscribe promise) exactly.
   */
  subscribeEvents(
    sessionId: string,
    onEvent: (event: ProtocolEvent) => void,
    options?: SubscribeEventsOptions,
  ): SessionEventSubscription {
    const encodedSessionId = encodeSessionId(sessionId);
    if (typeof onEvent !== "function") {
      throw new TypeError("subscribeEvents requires an onEvent callback");
    }
    const socket = this.#webSocketFactory(
      this.#eventsUrl(encodedSessionId, options?.replay === true),
    );
    const signal = options?.signal;

    let active = true;
    let closed = false;
    let unsubscribePromise: Promise<void> | undefined;
    let resolveClosed: (() => void) | undefined;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const reportError = (error: unknown): void => {
      try {
        options?.onError?.(error);
      } catch {
        // Never throw into the socket handler.
      }
    };

    const handleMessage: (event: MinimalWebSocketMessageEvent) => void = (event) => {
      if (!active || closed) {
        return;
      }
      const data: unknown = event?.data;
      if (typeof data !== "string") {
        reportError(
          new TypeError("received a WebSocket message whose data is not a string"),
        );
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch (error) {
        reportError(error);
        return;
      }
      if (!isProtocolEvent(parsed)) {
        reportError(new Error("received a WebSocket message that is not a ProtocolEvent"));
        return;
      }
      try {
        onEvent(parsed);
      } catch (error) {
        reportError(error);
      }
    };

    const handleError: (event: MinimalWebSocketErrorEvent) => void = (event) => {
      if (!active || closed) {
        return;
      }
      reportError(event);
    };

    const handleClose: (event: MinimalWebSocketCloseEvent) => void = () => {
      markClosed();
    };

    const handleAbort = (): void => {
      void subscription.unsubscribe();
    };

    function markClosed(): void {
      if (closed) {
        return;
      }
      closed = true;
      active = false;
      signal?.removeEventListener("abort", handleAbort);
      socket.removeEventListener("message", handleMessage);
      socket.removeEventListener("error", handleError);
      socket.removeEventListener("close", handleClose);
      resolveClosed?.();
    }

    socket.addEventListener("message", handleMessage);
    socket.addEventListener("error", handleError);
    socket.addEventListener("close", handleClose);

    const subscription: SessionEventSubscription = {
      unsubscribe(): Promise<void> {
        if (unsubscribePromise !== undefined) {
          return unsubscribePromise;
        }
        active = false;
        signal?.removeEventListener("abort", handleAbort);
        socket.removeEventListener("message", handleMessage);
        socket.removeEventListener("error", handleError);
        if (closed) {
          socket.removeEventListener("close", handleClose);
          unsubscribePromise = Promise.resolve();
          return unsubscribePromise;
        }
        unsubscribePromise = closedPromise;
        try {
          socket.close();
        } catch {
          socket.removeEventListener("close", handleClose);
          markClosed();
          return unsubscribePromise;
        }
        if (!closed && socketLooksClosed(socket)) {
          socket.removeEventListener("close", handleClose);
          markClosed();
        }
        return unsubscribePromise;
      },
    };

    if (signal !== undefined) {
      if (signal.aborted) {
        void subscription.unsubscribe();
      } else {
        signal.addEventListener("abort", handleAbort, { once: true });
      }
    }

    return subscription;
  }

  #eventsUrl(encodedSessionId: string, replay = false): string {
    let wsBase = this.#baseUrl;
    if (wsBase.startsWith("http://")) {
      wsBase = `ws://${wsBase.slice("http://".length)}`;
    } else if (wsBase.startsWith("https://")) {
      wsBase = `wss://${wsBase.slice("https://".length)}`;
    }
    const replayParam = replay ? "&replay=1" : "";
    return `${wsBase}/sessions/${encodedSessionId}/events?token=${encodeURIComponent(this.#token)}${replayParam}`;
  }

  /**
   * Awaits a Treaty call and maps its `{ data, error, status }` result
   * onto the client's established error shapes:
   * - Treaty creation failures (the fetcher threw) arrive as an error
   *   whose value is the original cause -> `SessionClientError` with
   *   that message and cause, no status (as the manual client did);
   * - a parsed `ProtocolError` body -> status + code + message;
   * - any other error body -> status + sanitized text excerpt;
   * - a success body that is not a JSON object -> status-tagged error.
   * A rejecting Treaty promise (unparseable JSON success body) maps to
   * the manual client's "invalid JSON response" error.
   */
  async #invoke<T>(pending: Promise<unknown>): Promise<T> {
    let result: unknown;
    try {
      result = await pending;
    } catch (error) {
      throw new SessionClientError(`invalid JSON response: ${toMessage(error)}`, {
        cause: error,
      });
    }
    if (!isPlainRecord(result) || !("data" in result) || !("error" in result)) {
      throw new SessionClientError("invalid response from treaty client");
    }
    const status: unknown = result["status"];
    const statusOption =
      typeof status === "number" ? { status } : undefined;
    const error: unknown = result["error"];
    if (error === null) {
      const data: unknown = result["data"];
      // Shallow success validation: the contract promises a JSON object.
      if (!isPlainRecord(data)) {
        throw new SessionClientError(
          "response body is not a JSON object",
          statusOption,
        );
      }
      return data as unknown as T;
    }
    // Treaty's error is an EdenFetchError instance (not a plain
    // record), so read `value` by property access.
    const value: unknown =
      typeof error === "object" && error !== null && "value" in error
        ? (error as { value: unknown }).value
        : undefined;
    if (value instanceof Error) {
      throw new SessionClientError(value.message, { cause: value });
    }
    const protocolError = protocolErrorFromValue(value);
    if (protocolError !== undefined) {
      throw new SessionClientError(protocolError.error.message, {
        ...(statusOption ?? {}),
        code: protocolError.error.code,
      });
    }
    let excerpt = "";
    if (typeof value === "string") {
      excerpt = value;
    } else if (value !== undefined) {
      try {
        excerpt = JSON.stringify(value) ?? "";
      } catch {
        excerpt = "";
      }
    }
    excerpt = excerpt.slice(0, HTTP_ERROR_EXCERPT_CHARS);
    throw new SessionClientError(
      statusOption !== undefined
        ? excerpt.length > 0
          ? `HTTP ${statusOption.status}: ${excerpt}`
          : `HTTP ${statusOption.status}`
        : excerpt.length > 0
          ? excerpt
          : "HTTP request failed",
      statusOption,
    );
  }

  async #requestText(
    path: string,
    init: { method: string; signal?: AbortSignal },
  ): Promise<string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#token}`,
    };
    const fetchInit: RequestInit = {
      method: init.method,
      headers,
      ...(init.signal !== undefined ? { signal: init.signal } : {}),
    };
    let response: Response;
    try {
      response = await this.#fetchFn(`${this.#baseUrl}${path}`, fetchInit);
    } catch (error) {
      throw new SessionClientError(toMessage(error), { cause: error });
    }
    const status: unknown = response.status;
    const ok =
      typeof status === "number"
        ? status >= 200 && status < 300
        : response.ok === true;
    if (!ok) {
      const text = await readBodyTextBestEffort(response);
      const protocolError = parseProtocolError(text);
      if (protocolError !== undefined) {
        throw new SessionClientError(protocolError.error.message, {
          ...(typeof status === "number" ? { status } : {}),
          code: protocolError.error.code,
        });
      }
      const excerpt = text.slice(0, HTTP_ERROR_EXCERPT_CHARS);
      throw new SessionClientError(
        typeof status === "number"
          ? excerpt.length > 0
            ? `HTTP ${status}: ${excerpt}`
            : `HTTP ${status}`
          : excerpt.length > 0
            ? excerpt
            : "HTTP request failed",
        typeof status === "number" ? { status } : undefined,
      );
    }
    try {
      if (typeof response.text === "function") {
        return await response.text();
      }
      const parsed: unknown = await response.json();
      if (typeof parsed === "string") {
        return parsed;
      }
      return JSON.stringify(parsed) ?? "";
    } catch (error) {
      throw new SessionClientError(
        `failed to read response text: ${toMessage(error)}`,
        {
          ...(typeof status === "number" ? { status } : {}),
          cause: error,
        },
      );
    }
  }

}

function memoryScopeQuery(scope?: { kind: string; id: string }): string {
  if (scope === undefined) {
    return "";
  }
  return `?scopeKind=${encodeURIComponent(scope.kind)}&scopeId=${encodeURIComponent(scope.id)}`;
}

function encodeSessionId(sessionId: string): string {
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    throw new TypeError("sessionId must be a non-empty string");
  }
  return encodeURIComponent(sessionId);
}

async function readBodyTextBestEffort(response: Response): Promise<string> {
  try {
    if (typeof response.text === "function") {
      return await response.text();
    }
  } catch {
    return "";
  }
  try {
    const parsed: unknown = await response.json();
    if (typeof parsed === "string") {
      return parsed;
    }
    return JSON.stringify(parsed) ?? "";
  } catch {
    return "";
  }
}

/**
 * Some WebSocket doubles signal completion synchronously from `close()`
 * by flipping `readyState`/`closed` without emitting `"close"`. The
 * global WebSocket reports `CLOSING` after `close()`, so awaiting its
 * `"close"` event remains the normal path there.
 */
function socketLooksClosed(socket: MinimalWebSocket): boolean {
  const record = socket as unknown as Record<string, unknown>;
  return record["readyState"] === 3 || record["closed"] === true;
}
