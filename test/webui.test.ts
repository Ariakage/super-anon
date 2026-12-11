import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProtocolEvent } from "../src/protocol/index.ts";
import {
  SessionService,
  type SessionRunner,
} from "../src/runtime/index.ts";
import {
  createSessionRequestHandler,
  loadWebUiAssets,
  startSessionServer,
  type RunningServer,
  type WebUiAssets,
} from "../src/server/index.ts";
import { WebUiState, formatElapsed } from "../src/web/view.ts";
import { parseTokenJson } from "../src/web/main.ts";

const completeRunner: SessionRunner = async () => ({
  status: "completed",
  text: "hi",
  turns: 1,
  toolCalls: 0,
});

const fixtureAssets: WebUiAssets = {
  htmlTemplate:
    '<html><script type="application/json" id="anon-token">__ANON_TOKEN_JSON__</script><script type="module" src="/webui.js"></script></html>',
  javascript: "console.log('webui-fixture');",
};

function makeEvent(
  fields: Partial<ProtocolEvent> & { type: ProtocolEvent["type"] },
): ProtocolEvent {
  return {
    eventId: "e-1",
    sessionId: "s-1",
    sequence: 0,
    timestamp: "2026-12-11T00:00:00.000Z",
    ...fields,
  } as ProtocolEvent;
}

describe("WebUiState", () => {
  test("assistant deltas merge, completion clears busy, finishReason is shown when not stop", () => {
    const state = new WebUiState();
    state.selectSession("s-1");
    state.noteUserText("hello");
    state.applyEvent(makeEvent({ type: "assistant.delta", text: "he" }));
    state.applyEvent(makeEvent({ type: "assistant.delta", text: "llo" }));
    expect(state.busy).toBe(true);
    expect(state.transcriptLines()).toEqual(["> hello", "hello"]);
    state.applyEvent(
      makeEvent({ type: "assistant.completed", text: "hello", finishReason: "length" }),
    );
    expect(state.busy).toBe(false);
    expect(state.transcriptLines()).toEqual(["> hello", "hello", "# (length)"]);
  });

  test("worker lifecycle populates the panel and freezes elapsed at completion", () => {
    const state = new WebUiState();
    state.selectSession("s-1");
    state.applyEvent(
      makeEvent({
        type: "worker.queued",
        workItemId: "w-12345678",
        worker: { kind: "native" },
        modelId: "m-1",
        timestamp: "2026-12-11T00:00:00.000Z",
      }),
    );
    state.applyEvent(
      makeEvent({
        type: "worker.started",
        workItemId: "w-12345678",
        worker: { kind: "native" },
        modelId: "m-1",
        startedAt: "2026-12-11T00:00:01.000Z",
        timestamp: "2026-12-11T00:00:01.000Z",
      }),
    );
    const runningMs = Date.parse("2026-12-11T00:00:02.500Z");
    expect(state.workerLines(runningMs)).toEqual(["* w-123456 native m-1 running 1.5s"]);
    state.applyEvent(
      makeEvent({
        type: "worker.completed",
        workItemId: "w-12345678",
        report: { summary: "done", artifacts: [], errors: [] },
        timestamp: "2026-12-11T00:00:03.000Z",
      }),
    );
    expect(state.workerLines(Date.parse("2026-12-11T00:00:09.000Z"))).toEqual([
      "* w-123456 native m-1 done 2.0s",
    ]);
  });

  test("selection and router decisions render as system lines; select resets state", () => {
    const state = new WebUiState();
    state.selectSession("s-1");
    state.applyEvent(
      makeEvent({
        type: "model.selection",
        selection: {
          taskType: "coding",
          ranking: [{ modelId: "m-1", rank: 1, score: 90 }],
          pick: "m-1",
          reasons: ["top score"],
        },
      }),
    );
    state.applyEvent(
      makeEvent({
        type: "router.decision",
        decision: { summary: "Calling tools: dispatch_workers", subtasks: [] },
      }),
    );
    expect(state.transcriptLines()).toEqual([
      "# [model] coding -> m-1 (top score)",
      "# [router] Calling tools: dispatch_workers",
    ]);
    state.selectSession("s-2");
    expect(state.transcriptLines()).toEqual([]);
    expect(state.workerLines(0)).toEqual([]);
  });

  test("formatElapsed clamps and formats one decimal", () => {
    expect(formatElapsed(1500)).toBe("1.5s");
    expect(formatElapsed(-5)).toBe("0.0s");
    expect(formatElapsed(0)).toBe("0.0s");
  });
});

describe("WebUI page routes", () => {
  test("serves the page with injected token and the bundle without Bearer auth", async () => {
    const service = new SessionService({ runner: completeRunner });
    const handler = createSessionRequestHandler({
      service,
      token: "test-token",
      webUi: fixtureAssets,
      logger: () => {},
    });

    const page = await handler(new Request("http://127.0.0.1/"));
    expect(page?.status).toBe(200);
    expect(page?.headers.get("content-type")).toContain("text/html");
    const html = await page?.text();
    expect(html).toContain('"test-token"');
    expect(html).not.toContain("__ANON_TOKEN_JSON__");

    const bundle = await handler(new Request("http://127.0.0.1/webui.js"));
    expect(bundle?.status).toBe(200);
    expect(bundle?.headers.get("content-type")).toContain("text/javascript");
    expect(await bundle?.text()).toContain("webui-fixture");

    const postPage = await handler(
      new Request("http://127.0.0.1/", { method: "POST" }),
    );
    expect(postPage?.status).toBe(405);

    const api = await handler(new Request("http://127.0.0.1/sessions"));
    expect(api?.status).toBe(401);
  });

  test("page routes still enforce the loopback Host check and 404 without assets", async () => {
    const service = new SessionService({ runner: completeRunner });
    const handler = createSessionRequestHandler({
      service,
      token: "test-token",
      webUi: fixtureAssets,
      logger: () => {},
    });
    const badHost = await handler(
      new Request("http://127.0.0.1/", { headers: { host: "evil.example" } }),
    );
    expect(badHost?.status).toBe(403);

    const noAssets = createSessionRequestHandler({
      service,
      token: "test-token",
      logger: () => {},
    });
    const missing = await noAssets(new Request("http://127.0.0.1/"));
    expect(missing?.status).toBe(404);
  });

  test("parseTokenJson extracts the injected token and rejects junk", () => {
    expect(parseTokenJson('"abc123"')).toBe("abc123");
    expect(parseTokenJson("")).toBe("");
    expect(parseTokenJson(null)).toBe("");
    expect(parseTokenJson("not json")).toBe("");
    expect(parseTokenJson("123")).toBe("");
  });

  test("real assets bundle from src/web", async () => {
    const assets = await loadWebUiAssets();
    expect(assets.htmlTemplate).toContain('id="transcript"');
    expect(assets.htmlTemplate).toContain("__ANON_TOKEN_JSON__");
    // Token delivery uses a JSON data block, not an inline script
    // (which the page's own CSP would block).
    expect(assets.htmlTemplate).toContain('type="application/json" id="anon-token"');
    expect(assets.htmlTemplate).not.toContain("<script>window.__ANON_TOKEN__");
    expect(assets.javascript).toContain("no sessions");
    expect(assets.javascript.length).toBeGreaterThan(1000);
  });

  test("a real server serves the page and bundle and still guards the API", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-webui-"));
    let server: RunningServer | undefined;
    try {
      server = await startSessionServer({
        port: 0,
        token: "webui-token",
        runner: completeRunner,
        stateFilePath: join(dir, "server.json"),
        logger: () => {},
      });
      const page = await fetch(`${server.url}/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('"webui-token"');

      const bundle = await fetch(`${server.url}/webui.js`);
      expect(bundle.status).toBe(200);
      expect(await bundle.text()).toContain("no sessions");

      const api = await fetch(`${server.url}/sessions`);
      expect(api.status).toBe(401);
    } finally {
      await server?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
