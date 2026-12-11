import { Elysia, t } from "elysia";
import type { ModelAdminApi } from "./composition.ts";
import {
  HttpRequestError,
  assertLoopbackRequest,
  bearerToken,
  parseMemoryScope,
  parseMemoryScopeQuery,
  parseRequestUrl,
  pathSegmentAt,
  redactRequestPath,
  tokenMatches,
  toProtocolError,
  type ProtocolErrorMapping,
} from "./http.ts";
import { renderWebUiHtml, type WebUiAssets } from "./webui.ts";
import type { ProtocolEvent } from "../protocol/index.ts";
import type { SessionService } from "../runtime/router/session-service.ts";

/**
 * The resident local service as an Elysia app (0012, 0015 revisit):
 * the Session API routes, admin settings/models/memory routes, the
 * WebUI page/assets, and the events WebSocket, with the hand-rolled
 * handler's wire contract preserved exactly (paths, methods, bodies,
 * statuses, `ProtocolError` JSON, auth, and redacted logging).
 * `serve.ts` binds it with `Bun.serve({ fetch: app.fetch, websocket })`
 * using Elysia's own `elysia/ws` dispatch handler.
 *
 * Security, applied to every request (0012):
 * - loopback `Host`/`Origin` checks in a global `onBeforeHandle`;
 * - Bearer auth on every API route; the WebUI page/assets are exempt
 *   (browsers cannot set the header on a navigation; the loopback
 *   checks still apply and the page is handed the token by injection);
 * - the events route authenticates by `?token=` query or Bearer.
 *
 * Unmatched routes never reach `onBeforeHandle`, so the single
 * `onError` mapper re-runs the same loopback/auth checks for them
 * before answering 405 (known path, wrong method) or 404.
 */

export interface SessionAppDeps {
  service: SessionService;
  token: string;
  logger?: (line: string) => void;
  /** WebUI page/bundle assets; when absent the page routes 404. */
  webUi?: WebUiAssets;
  /** Model/settings admin API; when absent the admin routes 404. */
  admin?: ModelAdminApi;
}

const idParams = t.Object({ id: t.String() });
const assetParams = t.Object({ asset: t.String() });

const effortSchema = t.Union([
  t.Literal("low"),
  t.Literal("medium"),
  t.Literal("high"),
  t.Literal("xhigh"),
  t.Literal("max"),
]);

const acpHarnessSchema = t.Object(
  {
    command: t.Array(t.String()),
    cwd: t.Optional(t.String()),
    permission: t.Optional(t.Union([t.Literal("deny"), t.Literal("allow")])),
  },
  { additionalProperties: false },
);

const settingsBodySchema = t.Object(
  {
    routerModel: t.Optional(t.String()),
    defaultEffort: t.Optional(effortSchema),
    modelEfforts: t.Optional(t.Record(t.String(), effortSchema)),
    acpHarnesses: t.Optional(t.Record(t.String(), acpHarnessSchema)),
    watchdog: t.Optional(
      t.Object(
        {
          idleTimeoutMs: t.Optional(t.Number()),
          maxRunMs: t.Optional(t.Number()),
          intervalMs: t.Optional(t.Number()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const stringListSchema = t.Array(t.String());

const channelsBodySchema = t.Object(
  {
    telegram: t.Optional(
      t.Object(
        {
          botToken: t.Optional(t.String()),
          allowChatIds: t.Optional(stringListSchema),
          allowUserIds: t.Optional(stringListSchema),
        },
        { additionalProperties: false },
      ),
    ),
    lark: t.Optional(
      t.Object(
        {
          appId: t.Optional(t.String()),
          appSecret: t.Optional(t.String()),
          region: t.Optional(
            t.Union([t.Literal("feishu"), t.Literal("lark")]),
          ),
          allowChatIds: t.Optional(stringListSchema),
          allowUserIds: t.Optional(stringListSchema),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

const modelEntryBodySchema = t.Object(
  {
    id: t.Optional(t.String()),
    benchmarks: t.Optional(t.Record(t.String(), t.Number({ minimum: 0 }))),
    cost: t.Optional(
      t.Object(
        {
          inputUsdPerMillionTokens: t.Optional(t.Number({ minimum: 0 })),
          outputUsdPerMillionTokens: t.Optional(t.Number({ minimum: 0 })),
          perRequestUsd: t.Optional(t.Number({ minimum: 0 })),
        },
        { additionalProperties: false },
      ),
    ),
    latency: t.Optional(
      t.Object(
        {
          timeToFirstTokenMs: t.Optional(t.Number({ minimum: 0 })),
          outputTokensPerSecond: t.Optional(t.Number({ minimum: 0 })),
        },
        { additionalProperties: false },
      ),
    ),
    tags: t.Optional(t.Array(t.String())),
    effort: t.Optional(effortSchema),
  },
  { additionalProperties: false },
);

const memoryScopeBodySchema = t.Object({
  // The protocol type carries kind as an open string; the handler's
  // parseMemoryScope validates it against the known scope kinds.
  kind: t.String(),
  id: t.String(),
});

const sendMessageBodySchema = t.Object({
  content: t.String(),
  memoryScope: t.Optional(memoryScopeBodySchema),
});

const memoryQuerySchema = t.Object({
  scopeKind: t.Optional(t.String()),
  scopeId: t.Optional(t.String()),
});

const eventsQuerySchema = t.Object({
  token: t.Optional(t.String()),
  replay: t.Optional(t.String()),
});

/** Splits a pathname into raw segments (leading slash dropped). */
function rawSegments(pathname: string): string[] {
  const trimmed =
    pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (trimmed === "/" || trimmed === "") {
    return [];
  }
  const parts = trimmed.split("/");
  return parts[0] === "" ? parts.slice(1) : parts;
}

interface KnownPattern {
  segments: readonly (string | null)[];
  methods: ReadonlySet<string> | "ALL";
}

/** Route shapes for the 404-vs-405 decision on unmatched requests. */
const KNOWN_PATTERNS: readonly KnownPattern[] = [
  { segments: [], methods: new Set(["GET"]) },
  { segments: ["index.html"], methods: new Set(["GET"]) },
  { segments: ["favicon.ico"], methods: "ALL" },
  { segments: ["webui.js"], methods: new Set(["GET"]) },
  { segments: ["sessions"], methods: new Set(["GET", "POST"]) },
  { segments: ["sessions", null], methods: new Set(["GET"]) },
  { segments: ["sessions", null, "messages"], methods: new Set(["POST"]) },
  { segments: ["sessions", null, "cancel"], methods: new Set(["POST"]) },
  { segments: ["sessions", null, "events"], methods: new Set(["GET"]) },
  { segments: ["admin", "settings"], methods: new Set(["GET", "PUT"]) },
  { segments: ["admin", "models"], methods: new Set(["GET"]) },
  { segments: ["admin", "models", null], methods: new Set(["PUT", "DELETE"]) },
  { segments: ["admin", "memory"], methods: new Set(["GET"]) },
  { segments: ["admin", "memory.md"], methods: new Set(["GET"]) },
  { segments: ["admin", "memory", null], methods: new Set(["DELETE"]) },
];

function methodMismatchMapping(
  method: string,
  pathname: string,
): ProtocolErrorMapping | undefined {
  const segments = rawSegments(pathname);
  for (const pattern of KNOWN_PATTERNS) {
    if (pattern.segments.length !== segments.length) {
      continue;
    }
    const matches = pattern.segments.every((expected, index) => {
      const actual = segments[index] ?? "";
      return expected === null ? actual.length > 0 : expected === actual;
    });
    if (!matches) {
      continue;
    }
    if (pattern.methods === "ALL" || pattern.methods.has(method)) {
      return undefined;
    }
    const trimmed =
      pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
    return {
      status: 405,
      code: "method_not_allowed",
      message:
        trimmed === "/sessions"
          ? `method ${method} is not allowed for /sessions`
          : `method ${method} is not allowed for this route`,
    };
  }
  return undefined;
}

export function createSessionApp(deps: SessionAppDeps) {
  if (typeof deps?.token !== "string" || deps.token.length === 0) {
    throw new TypeError("createSessionApp requires a non-empty token");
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
    throw new TypeError("createSessionApp requires a SessionService");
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

  const subscriptions = new WeakMap<object, () => void>();

  const jsAsset = (): { content: string; contentType: string } | undefined => {
    if (webUi === undefined) {
      return undefined;
    }
    return (
      webUi.assets["webui.js"] ??
      Object.values(webUi.assets).find((asset) =>
        asset.contentType.startsWith("text/javascript"),
      )
    );
  };

  const assetForBasename = (
    basename: string,
  ): { content: string; contentType: string } | undefined => {
    if (webUi === undefined) {
      return undefined;
    }
    return basename === "webui.js"
      ? jsAsset()
      : webUi.assets[basename];
  };

  const isEventsPath = (pathname: string): boolean => {
    const segments = rawSegments(pathname);
    return (
      segments.length === 3 &&
      segments[0] === "sessions" &&
      (segments[1] ?? "").length > 0 &&
      segments[2] === "events"
    );
  };

  const isWebUiExemptPath = (pathname: string): boolean => {
    const segments = rawSegments(pathname);
    if (segments.length === 0) {
      return true;
    }
    if (segments.length !== 1) {
      return false;
    }
    const segment = segments[0] ?? "";
    if (segment === "index.html" || segment === "favicon.ico") {
      return true;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (decoded === "webui.js") {
      // The legacy bundle path stays exempt even with no assets
      // loaded (it then 404s in the handler, as before).
      return webUi === undefined || assetForBasename(decoded) !== undefined;
    }
    return webUi !== undefined && assetForBasename(decoded) !== undefined;
  };

  const isAuthorized = (request: Request, url: URL): boolean => {
    if (isEventsPath(url.pathname)) {
      return (
        tokenMatches(url.searchParams.get("token"), token) ||
        tokenMatches(bearerToken(request), token)
      );
    }
    if (isWebUiExemptPath(url.pathname)) {
      return true;
    }
    return tokenMatches(bearerToken(request), token);
  };

  const requireAdmin = (): ModelAdminApi => {
    if (admin === undefined) {
      throw new HttpRequestError(404, "not_found", "model admin is not available");
    }
    return admin;
  };

  const logRequest = (
    request: Request,
    statusCode: number,
    pathname: string,
  ): void => {
    // A successful WebSocket upgrade is logged as 101 even though the
    // route handler itself completes with Elysia's default 200.
    const loggedStatus =
      statusCode === 200 && isEventsPath(pathname) ? 101 : statusCode;
    safeLog(
      `${request.method.toUpperCase()} ${redactRequestPath(request.url)} ${loggedStatus}`,
    );
  };

  const unmatchedMapping = (request: Request): ProtocolErrorMapping => {
    const url = parseRequestUrl(request);
    try {
      assertLoopbackRequest(request, url);
    } catch (error) {
      return toProtocolError(error);
    }
    if (!isAuthorized(request, url)) {
      return { status: 401, code: "unauthorized", message: "unauthorized" };
    }
    const method = request.method.toUpperCase();
    return (
      methodMismatchMapping(method, url.pathname) ?? {
        status: 404,
        code: "not_found",
        message: "route not found",
      }
    );
  };

  const serveWebUiPage = (): Response => {
    if (webUi === undefined) {
      throw new HttpRequestError(404, "not_found", "WebUI is not available");
    }
    return new Response(renderWebUiHtml(webUi, token), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'",
      },
    });
  };

  return new Elysia()
    .onBeforeHandle(({ request }) => {
      const url = parseRequestUrl(request);
      assertLoopbackRequest(request, url);
      if (!isAuthorized(request, url)) {
        throw new HttpRequestError(401, "unauthorized", "unauthorized");
      }
    })
    .mapResponse(({ request, path, set, response }) => {
      // Logging lives in mapResponse (not onAfterResponse, which only
      // fires on the Bun.serve path): it runs for successes and
      // matched-route errors alike under both `app.handle` and the
      // bound server. Unmatched (NOT_FOUND) requests never reach it
      // when onError returns an explicit Response, so onError logs
      // those itself.
      const statusCode =
        response instanceof Response
          ? response.status
          : typeof set.status === "number"
            ? set.status
            : 200;
      logRequest(request, statusCode, path);
    })
    .onError(({ code, error, request, set }) => {
      const mapping: ProtocolErrorMapping =
        code === "VALIDATION" || code === "PARSE"
          ? { status: 400, code: "invalid_request", message: "invalid request" }
          : code === "NOT_FOUND"
            ? unmatchedMapping(request)
            : toProtocolError(error);
      if (code === "NOT_FOUND") {
        logRequest(
          request,
          mapping.status,
          parseRequestUrl(request).pathname,
        );
      }
      set.status = mapping.status;
      // Explicit Response (not Elysia's `status()` helper): on the
      // NOT_FOUND path under `app.handle` the helper's body is dropped.
      return new Response(
        JSON.stringify({
          error: { code: mapping.code, message: mapping.message },
        }),
        {
          status: mapping.status,
          headers: { "content-type": "application/json" },
        },
      );
    })
    .onParse(async ({ request, path }) => {
      // Legacy leniency: the hand-rolled handler JSON-parsed bodies
      // regardless of Content-Type. Elysia's stock parsers key off the
      // header (missing/`text/plain` bodies never reach validation as
      // objects), so parse here ourselves. Empty bodies stay
      // undefined — except session creation, which the legacy handler
      // accepted with no body at all (`{}` there). On routes that take
      // a JSON-object body, malformed/non-object JSON is the legacy
      // 400 raised here (Elysia's object-schema normalization would
      // otherwise coerce it to `{}`); field-level checks remain with
      // the route schemas and downstream validators.
      const expectsJsonObject =
        path === "/sessions" ||
        path.startsWith("/admin/") ||
        path.endsWith("/messages");
      const text = await request.text();
      if (text.trim().length === 0) {
        return path === "/sessions" ? {} : undefined;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        if (expectsJsonObject) {
          throw new HttpRequestError(
            400,
            "invalid_request",
            "request body is not valid JSON",
          );
        }
        return text;
      }
      if (
        expectsJsonObject &&
        (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      ) {
        throw new HttpRequestError(
          400,
          "invalid_request",
          "request body must be a JSON object",
        );
      }
      return parsed;
    })
    .post(
      "/sessions",
      async ({ body }) =>
        service.createSession(
          body.title !== undefined ? { title: body.title } : {},
        ),
      { body: t.Object({ title: t.Optional(t.String()) }) },
    )
    .get("/sessions", async () => service.listSessions())
    .get(
      "/sessions/:id",
      async ({ path }) => service.getSessionState(pathSegmentAt(path, 1)),
      { params: idParams },
    )
    .post(
      "/sessions/:id/messages",
      async ({ path, body }) => {
        const memoryScope = parseMemoryScope(body["memoryScope"]);
        // SessionService.sendMessage awaits the whole run; that is the
        // current contract (events still stream over WebSocket meanwhile).
        return service.sendMessage(
          pathSegmentAt(path, 1),
          { content: body.content },
          memoryScope !== undefined ? { memoryScope } : undefined,
        );
      },
      { params: idParams, body: sendMessageBodySchema },
    )
    .post(
      "/sessions/:id/cancel",
      async ({ path }) => service.cancelSession(pathSegmentAt(path, 1)),
      { params: idParams },
    )
    .get("/admin/settings", async () => requireAdmin().getSettings())
    .put(
      "/admin/settings",
      async ({ body }) => ({
        settings: await requireAdmin().saveSettings(body),
      }),
      { body: settingsBodySchema },
    )
    .get("/admin/models", async () => requireAdmin().listModels())
    .put(
      "/admin/models/:id",
      async ({ path, body }) => {
        const modelId = pathSegmentAt(path, 2);
        const bodyId: unknown = body["id"];
        if (bodyId !== undefined && bodyId !== modelId) {
          throw new HttpRequestError(
            400,
            "invalid_request",
            "model id in body does not match the path",
          );
        }
        return requireAdmin().upsertModel({ ...body, id: modelId });
      },
      { params: idParams, body: modelEntryBodySchema },
    )
    .delete(
      "/admin/models/:id",
      async ({ path }) => ({
        deleted: await requireAdmin().deleteModel(pathSegmentAt(path, 2)),
      }),
      { params: idParams },
    )
    .get(
      "/admin/memory",
      async ({ request }) => ({
        memories: await requireAdmin().listMemory(
          parseMemoryScopeQuery(parseRequestUrl(request)),
        ),
      }),
      { query: memoryQuerySchema },
    )
    .get(
      "/admin/memory.md",
      async ({ request }) => {
        const markdown = await requireAdmin().exportMemoryMarkdown(
          parseMemoryScopeQuery(parseRequestUrl(request)),
        );
        return new Response(markdown, {
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      },
      { query: memoryQuerySchema },
    )
    .delete(
      "/admin/memory/:id",
      async ({ path }) => ({
        deleted: await requireAdmin().deleteMemory(pathSegmentAt(path, 2)),
      }),
      { params: idParams },
    )
    .get("/admin/channels", async () => requireAdmin().getChannels())
    .put(
      "/admin/channels",
      async ({ body }) => ({
        status: await requireAdmin().saveChannels(body),
      }),
      { body: channelsBodySchema },
    )
    .get("/", () => serveWebUiPage())
    .get("/index.html", () => serveWebUiPage())
    .all(
      "/:asset",
      ({ request, path }) => {
        const assetName = pathSegmentAt(path, 0);
        if (assetName === "favicon.ico") {
          return new Response(null, { status: 204 });
        }
        const method = request.method.toUpperCase();
        if (method !== "GET") {
          // Reserved single-segment routes shadowed by this catch-all
          // still answer 405 (not 404) for the wrong method, as the
          // legacy dispatch did.
          if (
            assetName === "sessions" ||
            assetName === "index.html" ||
            assetName === "webui.js" ||
            assetForBasename(assetName) !== undefined
          ) {
            throw new HttpRequestError(
              405,
              "method_not_allowed",
              assetName === "sessions"
                ? `method ${method} is not allowed for /sessions`
                : `method ${method} is not allowed for this route`,
            );
          }
          throw new HttpRequestError(404, "not_found", "route not found");
        }
        if (webUi === undefined) {
          throw new HttpRequestError(404, "not_found", "WebUI is not available");
        }
        const asset = assetForBasename(assetName);
        if (asset === undefined) {
          throw new HttpRequestError(404, "not_found", "route not found");
        }
        return new Response(asset.content, {
          headers: {
            "content-type": asset.contentType,
            "cache-control": "no-store",
          },
        });
      },
      { params: assetParams },
    )
    .ws("/sessions/:id/events", {
      params: idParams,
      query: eventsQuerySchema,
      beforeHandle: async ({ path }) => {
        // Existence is verified (404 JSON) before the upgrade.
        // Elysia invokes a ws route's beforeHandle twice on the
        // success path (route lifecycle + adapter), which is harmless
        // for this read-only check.
        await service.getSessionState(pathSegmentAt(path, 1));
      },
      open(ws) {
        const sessionId = pathSegmentAt(ws.data.path, 1);
        const replay = ws.data.query["replay"] === "1";
        let unsubscribe: () => void;
        try {
          unsubscribe = service.subscribe(
            sessionId,
            (event: ProtocolEvent) => {
              try {
                ws.send(JSON.stringify(event));
              } catch {
                // One dead socket must not break publishing.
              }
            },
            replay ? { replay: true } : undefined,
          );
        } catch {
          try {
            ws.close();
          } catch {
            // Nothing else to do for an already-broken socket.
          }
          return;
        }
        subscriptions.set(ws.raw, unsubscribe);
      },
      close(ws) {
        const unsubscribe = subscriptions.get(ws.raw);
        if (unsubscribe !== undefined) {
          subscriptions.delete(ws.raw);
          unsubscribe();
        }
      },
    });
}

export type SessionApp = ReturnType<typeof createSessionApp>;
