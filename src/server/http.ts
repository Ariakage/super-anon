import type { ProtocolError } from "../protocol/index.ts";
import { ModelRegistryError } from "../runtime/model-registry/index.ts";
import { AnonSettingsError } from "../runtime/settings/index.ts";
import type { ModelAdminApi } from "./composition.ts";
import { renderWebUiHtml, type WebUiAssets } from "./webui.ts";
import {
  SessionBusyError,
  SessionNotFoundError,
} from "../runtime/router/session-service.ts";
import type { SessionService } from "../runtime/router/session-service.ts";
import type { MemoryScope } from "../runtime/router/memory-hooks.ts";

/**
 * HTTP/WebSocket transport for the resident local service (0012).
 *
 * This module is deliberately socket-free: {@link createSessionRequestHandler}
 * takes a standard `Request` and returns a standard `Response` (or
 * `undefined` after a successful WebSocket upgrade), so it can be unit
 * tested without binding a port. `src/server/serve.ts` binds it with
 * `Bun.serve` (0013 allows the server zone to import the runtime).
 *
 * Security, applied to every request (0012):
 * - loopback only: the `Host` header (falling back to the URL host when no
 *   header is present, as with in-process `Request` objects) and any
 *   `Origin` header must name a loopback host;
 * - a per-start token: Bearer for HTTP, `?token=` for the WebSocket
 *   upgrade, compared without an early exit on the secret;
 * - logs never contain the query string (which carries the WebSocket
 *   token), headers, or the token itself.
 */

/** Raised when a state file shows another live `anon serve` process. */
export class ServerAlreadyRunningError extends Error {
  readonly pid: number | undefined;
  readonly port: number | undefined;

  constructor(message: string, options?: { pid?: number; port?: number }) {
    super(message);
    this.name = "ServerAlreadyRunningError";
    this.pid = options?.pid;
    this.port = options?.port;
  }
}

/** Minimal structural view of the upgrade surface the handler needs. */
export interface SessionUpgradeServer {
  upgrade(
    request: Request,
    options?: { data?: unknown },
  ): boolean;
}

export interface SessionRequestHandlerDeps {
  service: SessionService;
  token: string;
  logger?: (line: string) => void;
  /** WebUI page/bundle assets; when absent the page routes 404. */
  webUi?: WebUiAssets;
  /** Model/settings admin API; when absent the admin routes 404. */
  admin?: ModelAdminApi;
}

export type SessionRequestHandler = (
  request: Request,
  server?: SessionUpgradeServer,
) => Promise<Response | undefined>;

/** Status/code/message triple used to build a `ProtocolError` body. */
export interface ProtocolErrorMapping {
  status: number;
  code: string;
  message: string;
}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
]);

/**
 * Returns only the pathname of `url`, dropping any query string or
 * fragment. The WebSocket token travels in `?token=`, so the query must
 * never reach a log line (0012). Falls back to stripping from the first
 * `?` when `url` is not parseable as an absolute URL.
 */
export function redactRequestPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    const queryStart = url.indexOf("?");
    return queryStart === -1 ? url : url.slice(0, queryStart);
  }
}

/**
 * Compares a candidate token with the expected one without an early exit
 * on the secret: the loop always runs over the longer input and folds
 * every difference (including the length difference) into one accumulator.
 * Length itself is still observable; content is not.
 */
export function tokenMatches(
  candidate: string | null | undefined,
  expected: string,
): boolean {
  const actual = candidate ?? "";
  let difference = actual.length ^ expected.length;
  const limit = Math.max(actual.length, expected.length);
  for (let index = 0; index < limit; index += 1) {
    const actualCode = index < actual.length ? actual.charCodeAt(index) : 0;
    const expectedCode = index < expected.length ? expected.charCodeAt(index) : 0;
    difference |= actualCode ^ expectedCode;
  }
  return difference === 0;
}

/** Maps an unknown thrown value onto a wire-safe protocol error. */
export function toProtocolError(error: unknown): ProtocolErrorMapping {
  if (error instanceof SessionNotFoundError) {
    return { status: 404, code: "session_not_found", message: error.message };
  }
  if (error instanceof SessionBusyError) {
    return { status: 409, code: "session_busy", message: error.message };
  }
  if (error instanceof HttpRequestError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  if (error instanceof AnonSettingsError || error instanceof ModelRegistryError) {
    // Validation issues name fields only — never values/secrets.
    return { status: 400, code: "invalid_request", message: error.message };
  }
  // Never leak internal messages (or anything that might embed secrets).
  return { status: 500, code: "internal", message: "internal error" };
}

/** Alias making the service-error mapping intent explicit at call sites. */
export const mapServiceError = toProtocolError;

/** Builds a JSON protocol response. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Builds a `ProtocolError` JSON response from a mapping. */
export function protocolErrorResponse(mapping: ProtocolErrorMapping): Response {
  const body: ProtocolError = {
    error: { code: mapping.code, message: mapping.message },
  };
  return jsonResponse(body, mapping.status);
}

/** Internal control-flow error carrying a wire-safe protocol mapping. */
export class HttpRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpRequestError";
    this.status = status;
    this.code = code;
  }
}

function badRequest(message: string): HttpRequestError {
  return new HttpRequestError(400, "invalid_request", message);
}

function forbidden(message: string): HttpRequestError {
  return new HttpRequestError(403, "forbidden", message);
}

function unauthorized(): HttpRequestError {
  return new HttpRequestError(401, "unauthorized", "unauthorized");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Normalizes a hostname for loopback comparison (`[::1]` -> `::1`). */
function normalizeHostname(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Extracts the hostname from a `Host` header value, allowing a port
 * suffix and bracketed IPv6 literals. Returns `undefined` when the value
 * is malformed (for example a non-numeric port).
 */
function hostnameFromHostHeader(hostHeader: string): string | undefined {
  const value = hostHeader.trim().toLowerCase();
  if (value.length === 0) {
    return undefined;
  }
  if (value.startsWith("[")) {
    const closing = value.indexOf("]");
    if (closing === -1) {
      return undefined;
    }
    const rest = value.slice(closing + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":") || !/^[0-9]+$/.test(rest.slice(1))) {
        return undefined;
      }
    }
    return value.slice(1, closing) || undefined;
  }
  const colon = value.indexOf(":");
  if (colon === -1) {
    return value;
  }
  const port = value.slice(colon + 1);
  if (!/^[0-9]+$/.test(port)) {
    return undefined;
  }
  return value.slice(0, colon) || undefined;
}

function isLoopbackHostname(hostname: string | undefined): boolean {
  return (
    hostname !== undefined && LOOPBACK_HOSTNAMES.has(normalizeHostname(hostname))
  );
}

/**
 * Checks the `Host` header. In-process `Request` objects carry no `Host`
 * header (it is normally added by the HTTP stack), so a missing header
 * falls back to the hostname of the request URL itself.
 */
function hostIsLoopback(request: Request, url: URL): boolean {
  const hostHeader = request.headers.get("host");
  if (hostHeader !== null) {
    return isLoopbackHostname(hostnameFromHostHeader(hostHeader));
  }
  return isLoopbackHostname(url.hostname);
}

function originIsLoopback(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) {
    return true;
  }
  let hostname: string;
  try {
    hostname = new URL(origin).hostname;
  } catch {
    // Includes the opaque-origin value `null`; treat anything that does
    // not parse as a loopback origin as cross-site.
    return false;
  }
  return isLoopbackHostname(hostname);
}

function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (header === null) {
    return undefined;
  }
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
  return match?.[1];
}

type RouteKind =
  | "sessions"
  | "session"
  | "messages"
  | "cancel"
  | "events"
  | "webui-page"
  | "webui-bundle"
  | "favicon"
  | "admin-settings"
  | "admin-models"
  | "admin-model"
  | "admin-memory"
  | "admin-memory-md"
  | "admin-memory-item"
  | "unknown";

interface ParsedRoute {
  kind: RouteKind;
  sessionId?: string;
}

function parseRoute(pathname: string): ParsedRoute {
  const trimmed =
    pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (trimmed === "/") {
    return { kind: "webui-page" };
  }
  if (trimmed === "") {
    return { kind: "unknown" };
  }
  const rawSegments = trimmed.split("/").filter((segment, index) => {
    // Keep empty interior segments visible so `/sessions//x` is not
    // silently treated as `/sessions/x`; drop only the leading empty
    // segment produced by the leading slash.
    return index !== 0 || segment.length !== 0;
  });
  const segments: string[] = [];
  for (const raw of rawSegments) {
    try {
      segments.push(decodeURIComponent(raw));
    } catch {
      throw badRequest("malformed path encoding");
    }
  }

  const [first, second, third] = segments;
  if (segments.length === 1 && first === "index.html") {
    return { kind: "webui-page" };
  }
  if (segments.length === 1 && first === "webui.js") {
    return { kind: "webui-bundle" };
  }
  if (segments.length === 1 && first === "favicon.ico") {
    return { kind: "favicon" };
  }
  if (segments.length === 1 && first === "sessions") {
    return { kind: "sessions" };
  }
  if (segments.length === 2 && first === "admin" && second === "settings") {
    return { kind: "admin-settings" };
  }
  if (segments.length === 2 && first === "admin" && second === "memory") {
    return { kind: "admin-memory" };
  }
  if (segments.length === 2 && first === "admin" && second === "memory.md") {
    return { kind: "admin-memory-md" };
  }
  if (
    segments.length === 3 &&
    first === "admin" &&
    second === "memory" &&
    third !== undefined &&
    third.length > 0
  ) {
    return { kind: "admin-memory-item", sessionId: third };
  }
  if (segments.length === 2 && first === "admin" && second === "models") {
    return { kind: "admin-models" };
  }
  if (
    segments.length === 3 &&
    first === "admin" &&
    second === "models" &&
    third !== undefined &&
    third.length > 0
  ) {
    return { kind: "admin-model", sessionId: third };
  }
  if (segments.length === 2 && first === "sessions" && second !== undefined && second.length > 0) {
    return { kind: "session", sessionId: second };
  }
  if (
    segments.length === 3 &&
    first === "sessions" &&
    second !== undefined &&
    second.length > 0
  ) {
    if (third === "messages") {
      return { kind: "messages", sessionId: second };
    }
    if (third === "cancel") {
      return { kind: "cancel", sessionId: second };
    }
    if (third === "events") {
      return { kind: "events", sessionId: second };
    }
  }
  return { kind: "unknown" };
}

async function readJsonObjectBody(
  request: Request,
  options: { allowEmpty: boolean },
): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    throw badRequest("request body could not be read");
  }
  if (text.trim().length === 0) {
    if (options.allowEmpty) {
      return {};
    }
    throw badRequest("request body must be a JSON object");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw badRequest("request body is not valid JSON");
  }
  if (!isPlainRecord(parsed)) {
    throw badRequest("request body must be a JSON object");
  }
  return parsed;
}

function parseRequestUrl(request: Request): URL {
  try {
    return new URL(request.url);
  } catch {
    // Tolerate relative URLs from in-process doubles.
    return new URL(request.url, "http://127.0.0.1");
  }
}

/**
 * Creates the Session API request handler (0012): every route from the
 * V1-16 client contract, loopback `Host`/`Origin` checks, per-start
 * token auth, redacted request logging, and `ProtocolError` bodies for
 * every failure.
 */
export function createSessionRequestHandler(
  deps: SessionRequestHandlerDeps,
): SessionRequestHandler {
  if (typeof deps?.token !== "string" || deps.token.length === 0) {
    throw new TypeError("createSessionRequestHandler requires a non-empty token");
  }
  if (
    deps.service === null ||
    typeof deps.service !== "object" ||
    typeof deps.service.createSession !== "function" ||
    typeof deps.service.listSessions !== "function" ||
    typeof deps.service.sendMessage !== "function" ||
    typeof deps.service.cancelSession !== "function" ||
    typeof deps.service.getSessionState !== "function"
  ) {
    throw new TypeError("createSessionRequestHandler requires a SessionService");
  }
  const { service, token, webUi, admin } = deps;
  const logger: (line: string) => void =
    deps.logger ?? ((line: string): void => console.log(line));

  const safeLog = (line: string): void => {
    try {
      logger(line);
    } catch {
      // A broken logger must not break request handling.
    }
  };

  return async (
    request: Request,
    server?: SessionUpgradeServer,
  ): Promise<Response | undefined> => {
    let status = 500;
    let response: Response | undefined;
    try {
      const url = parseRequestUrl(request);
      const route = parseRoute(url.pathname);
      const method = request.method.toUpperCase();

      if (!hostIsLoopback(request, url)) {
        throw forbidden("Host header is not a loopback host");
      }
      if (!originIsLoopback(request)) {
        throw forbidden("Origin header is not a loopback origin");
      }

      // The WebUI page/bundle skip Bearer auth: browsers cannot set the
      // header on a navigation, the Host/Origin loopback checks above
      // still apply, the bundle carries no secret, and the page is
      // handed the token by injection (same-user local trust boundary
      // as the 0600 state file). API routes always require the token.
      const isWebUiRoute =
        route.kind === "webui-page" ||
        route.kind === "webui-bundle" ||
        route.kind === "favicon";
      const authorized =
        isWebUiRoute ||
        (route.kind === "events"
          ? tokenMatches(url.searchParams.get("token"), token) ||
            tokenMatches(bearerToken(request), token)
          : tokenMatches(bearerToken(request), token));
      if (!authorized) {
        throw unauthorized();
      }

      switch (route.kind) {
        case "sessions": {
          if (method === "POST") {
            const body = await readJsonObjectBody(request, { allowEmpty: true });
            const title: unknown = body["title"];
            if (title !== undefined && typeof title !== "string") {
              throw badRequest("title must be a string");
            }
            const result = await service.createSession(
              title !== undefined ? { title } : {},
            );
            response = jsonResponse(result);
            status = 200;
          } else if (method === "GET") {
            response = jsonResponse(await service.listSessions());
            status = 200;
          } else {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for /sessions`,
            );
          }
          break;
        }
        case "session": {
          if (method !== "GET") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          response = jsonResponse(
            await service.getSessionState(requiredSessionId(route)),
          );
          status = 200;
          break;
        }
        case "messages": {
          if (method !== "POST") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          const body = await readJsonObjectBody(request, { allowEmpty: false });
          const content: unknown = body["content"];
          if (typeof content !== "string") {
            throw badRequest("content must be a string");
          }
          const memoryScope = parseMemoryScope(body["memoryScope"]);
          // SessionService.sendMessage awaits the whole run; that is the
          // current contract (events still stream over WebSocket meanwhile).
          response = jsonResponse(
            await service.sendMessage(
              requiredSessionId(route),
              { content },
              memoryScope !== undefined ? { memoryScope } : undefined,
            ),
          );
          status = 200;
          break;
        }
        case "cancel": {
          if (method !== "POST") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          response = jsonResponse(
            await service.cancelSession(requiredSessionId(route)),
          );
          status = 200;
          break;
        }
        case "events": {
          if (method !== "GET") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          const sessionId = requiredSessionId(route);
          // Verify existence (404 JSON) before attempting the upgrade.
          await service.getSessionState(sessionId);
          if (server === undefined) {
            throw new HttpRequestError(
              500,
              "internal",
              "websocket upgrade is unavailable",
            );
          }
          const replay = url.searchParams.get("replay") === "1";
          const upgraded = server.upgrade(request, { data: { sessionId, replay } });
          if (!upgraded) {
            throw new HttpRequestError(
              500,
              "internal",
              "websocket upgrade was refused",
            );
          }
          response = undefined;
          status = 101;
          break;
        }
        case "admin-settings": {
          if (admin === undefined) {
            throw new HttpRequestError(404, "not_found", "model admin is not available");
          }
          if (method === "GET") {
            response = jsonResponse(await admin.getSettings());
            status = 200;
          } else if (method === "PUT") {
            const body = await readJsonObjectBody(request, { allowEmpty: false });
            response = jsonResponse({ settings: await admin.saveSettings(body) });
            status = 200;
          } else {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          break;
        }
        case "admin-models": {
          if (admin === undefined) {
            throw new HttpRequestError(404, "not_found", "model admin is not available");
          }
          if (method !== "GET") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          response = jsonResponse(await admin.listModels());
          status = 200;
          break;
        }
        case "admin-model": {
          if (admin === undefined) {
            throw new HttpRequestError(404, "not_found", "model admin is not available");
          }
          const modelId = requiredSessionId(route);
          if (method === "PUT") {
            const body = await readJsonObjectBody(request, { allowEmpty: false });
            const bodyId: unknown = body["id"];
            if (bodyId !== undefined && bodyId !== modelId) {
              throw badRequest("model id in body does not match the path");
            }
            response = jsonResponse(await admin.upsertModel({ ...body, id: modelId }));
            status = 200;
          } else if (method === "DELETE") {
            response = jsonResponse({ deleted: await admin.deleteModel(modelId) });
            status = 200;
          } else {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          break;
        }
        case "admin-memory": {
          if (admin === undefined) {
            throw new HttpRequestError(404, "not_found", "model admin is not available");
          }
          if (method !== "GET") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          response = jsonResponse({
            memories: await admin.listMemory(parseMemoryScopeQuery(url)),
          });
          status = 200;
          break;
        }
        case "admin-memory-md": {
          if (admin === undefined) {
            throw new HttpRequestError(404, "not_found", "model admin is not available");
          }
          if (method !== "GET") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          response = new Response(
            await admin.exportMemoryMarkdown(parseMemoryScopeQuery(url)),
            {
              headers: {
                "content-type": "text/markdown; charset=utf-8",
                "cache-control": "no-store",
              },
            },
          );
          status = 200;
          break;
        }
        case "admin-memory-item": {
          if (admin === undefined) {
            throw new HttpRequestError(404, "not_found", "model admin is not available");
          }
          if (method !== "DELETE") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          response = jsonResponse({
            deleted: await admin.deleteMemory(requiredSessionId(route)),
          });
          status = 200;
          break;
        }
        case "favicon": {
          response = new Response(null, { status: 204 });
          status = 204;
          break;
        }
        case "webui-page": {
          if (method !== "GET") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          if (webUi === undefined) {
            throw new HttpRequestError(404, "not_found", "WebUI is not available");
          }
          response = new Response(renderWebUiHtml(webUi, token), {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "content-security-policy":
                "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'",
            },
          });
          status = 200;
          break;
        }
        case "webui-bundle": {
          if (method !== "GET") {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              `method ${method} is not allowed for this route`,
            );
          }
          if (webUi === undefined) {
            throw new HttpRequestError(404, "not_found", "WebUI is not available");
          }
          response = new Response(webUi.javascript, {
            headers: {
              "content-type": "text/javascript; charset=utf-8",
              "cache-control": "no-store",
            },
          });
          status = 200;
          break;
        }
        default: {
          throw new HttpRequestError(404, "not_found", "route not found");
        }
      }
    } catch (error) {
      const mapping = toProtocolError(error);
      status = mapping.status;
      response = protocolErrorResponse(mapping);
    }

    safeLog(`${request.method} ${redactRequestPath(request.url)} ${status}`);
    return response;
  };
}

const MEMORY_SCOPE_KINDS: ReadonlySet<string> = new Set([
  "local",
  "chat",
  "user",
  "session",
  "shared",
]);

function isMemoryScopeKind(value: string): value is MemoryScope["kind"] {
  return MEMORY_SCOPE_KINDS.has(value);
}

/** Validate an optional wire memory scope; undefined when absent. */
function parseMemoryScope(value: unknown): MemoryScope | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainRecord(value)) {
    throw badRequest("memoryScope must be an object with kind and id");
  }
  const kind: unknown = value["kind"];
  const id: unknown = value["id"];
  if (
    typeof kind !== "string" ||
    !isMemoryScopeKind(kind) ||
    typeof id !== "string" ||
    id.trim() === ""
  ) {
    throw badRequest(
      "memoryScope kind must be one of local, chat, user, session, shared and id non-empty",
    );
  }
  return { kind, id: id.trim() };
}

/** Optional `?scopeKind=&scopeId=` filter shared by the memory admin routes. */
function parseMemoryScopeQuery(url: URL): MemoryScope | undefined {
  const kind = url.searchParams.get("scopeKind");
  const id = url.searchParams.get("scopeId");
  if (kind === null && id === null) {
    return undefined;
  }
  if (kind === null || id === null || !isMemoryScopeKind(kind) || id.trim() === "") {
    throw badRequest(
      "scopeKind and scopeId must be provided together, with a valid kind and non-empty id",
    );
  }
  return { kind, id: id.trim() };
}

function requiredSessionId(route: ParsedRoute): string {
  if (route.sessionId === undefined || route.sessionId.length === 0) {
    throw new HttpRequestError(404, "not_found", "route not found");
  }
  return route.sessionId;
}
