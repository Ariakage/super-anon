import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProtocolEvent } from "../src/protocol/index.ts";
import {
  SessionService,
  type SessionRunner,
} from "../src/runtime/index.ts";
import tailwind from "bun-plugin-tailwind";
import {
  createSessionApp,
  loadWebUiAssets,
  startSessionServer,
  type RunningServer,
  type WebUiAssets,
} from "../src/server/index.ts";
import { WebUiState, formatElapsed } from "../src/web/view.ts";
import { parseTokenJson } from "../src/web/main.tsx";

const completeRunner: SessionRunner = async () => ({
  status: "completed",
  text: "hi",
  turns: 1,
  toolCalls: 0,
});

const fixtureAssets: WebUiAssets = {
  htmlTemplate:
    '<html><script type="application/json" id="anon-token">__ANON_TOKEN_JSON__</script><script type="module" src="/webui.js"></script></html>',
  assets: {
    "webui.js": {
      content: "console.log('webui-fixture');",
      contentType: "text/javascript",
    },
  },
};

function makeWebUiHandler(withAssets: boolean): (request: Request) => Promise<Response> {
  const service = new SessionService({ runner: completeRunner });
  const app = createSessionApp({
    service,
    token: "test-token",
    logger: () => {},
    ...(withAssets ? { webUi: fixtureAssets } : {}),
  });
  return (request: Request): Promise<Response> => app.handle(request);
}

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
    // Routing diagram feed: ranking/pick/reasons retained, reset on select.
    expect(state.selections).toHaveLength(1);
    expect(state.selections[0]?.pick).toBe("m-1");
    expect(state.selections[0]?.ranking[0]?.modelId).toBe("m-1");
    state.selectSession("s-2");
    expect(state.transcriptLines()).toEqual([]);
    expect(state.workerLines(0)).toEqual([]);
    expect(state.selections).toEqual([]);
  });

  test("formatElapsed clamps and formats one decimal", () => {
    expect(formatElapsed(1500)).toBe("1.5s");
    expect(formatElapsed(-5)).toBe("0.0s");
    expect(formatElapsed(0)).toBe("0.0s");
  });
});

describe("WebUI page routes", () => {
  test("serves the page with injected token and the bundle without Bearer auth", async () => {
    const handler = makeWebUiHandler(true);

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
    const handler = makeWebUiHandler(true);
    const badHost = await handler(
      new Request("http://127.0.0.1/", { headers: { host: "evil.example" } }),
    );
    expect(badHost?.status).toBe(403);

    const noAssets = makeWebUiHandler(false);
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

  test("real src/web entry bundles via Bun HTML bundling + Tailwind", async () => {
    // bun-plugin-tailwind's default export is the BunPlugin instance
    // itself (not a factory), so it goes into `plugins` directly; the
    // backend loader being migrated in parallel uses the same shape.
    const result = await Bun.build({
      entrypoints: [join(import.meta.dir, "..", "src", "web", "index.html")],
      target: "browser",
      plugins: [tailwind],
    });
    if (!result.success) {
      throw new Error(
        `WebUI HTML build failed: ${result.logs.map((log) => log.message).join("; ")}`,
      );
    }
    const byExtension = async (extension: string): Promise<string> => {
      const output = result.outputs.find((candidate) =>
        candidate.path.endsWith(extension),
      );
      if (output === undefined) {
        throw new Error(`WebUI build produced no ${extension} output`);
      }
      return output.text();
    };
    const html = await byExtension(".html");
    expect(html).toContain('id="root"');
    // Token delivery uses a JSON data block, not an inline script
    // (which the page's own CSP would block), and the placeholder the
    // server replaces per request survives bundling verbatim.
    expect(html).toContain('type="application/json" id="anon-token"');
    expect(html).toContain("__ANON_TOKEN_JSON__");
    expect(html).not.toContain("<script>window.__ANON_TOKEN__");

    const css = await byExtension(".css");
    expect(css).toContain(".bg-neutral-950");

    const javascript = await byExtension(".js");
    expect(javascript).toContain("New session");
    expect(javascript).toContain("Message the Router");
    expect(javascript.length).toBeGreaterThan(1000);

    const assets = await loadWebUiAssets();
    const jsAsset = Object.values(assets.assets).find(
      (asset) => asset.contentType === "text/javascript",
    );
    expect(jsAsset?.content).toContain("no sessions");
    const cssAsset = Object.values(assets.assets).find(
      (asset) => asset.contentType === "text/css",
    );
    expect(cssAsset?.content).toContain(".bg-neutral-950");
  });

  test("a real server serves the page and bundle and still guards the API", async () => {
    const dir = mkdtempSync(join(tmpdir(), "anon-webui-"));
    let server: RunningServer | undefined;
    try {
      // Fixture assets keep this route test on the current backend's
      // asset shape; serving the real Bun-bundled entry is covered by
      // the build smoke above (the loader migration lands separately).
      server = await startSessionServer({
        port: 0,
        token: "webui-token",
        runner: completeRunner,
        webUi: fixtureAssets,
        stateFilePath: join(dir, "server.json"),
        logger: () => {},
      });
      const page = await fetch(`${server.url}/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('"webui-token"');

      const bundle = await fetch(`${server.url}/webui.js`);
      expect(bundle.status).toBe(200);
      expect(await bundle.text()).toContain("webui-fixture");

      const api = await fetch(`${server.url}/sessions`);
      expect(api.status).toBe(401);
    } finally {
      await server?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
