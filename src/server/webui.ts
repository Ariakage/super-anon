import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * WebUI assets for `anon serve` (V1-18): the HTML shell lives in
 * `src/web/index.html` and the browser code in `src/web/main.ts` is
 * bundled with Bun.build at server start. Server code reads these by
 * path (the server zone may not import the web zone, 0013).
 */
export interface WebUiAssets {
  htmlTemplate: string;
  javascript: string;
}

/** Placeholder in index.html replaced per-request with the JSON token. */
export const TOKEN_PLACEHOLDER = "__ANON_TOKEN_JSON__";

export function renderWebUiHtml(assets: WebUiAssets, token: string): string {
  return assets.htmlTemplate.replaceAll(TOKEN_PLACEHOLDER, JSON.stringify(token));
}

export async function loadWebUiAssets(webDir?: string): Promise<WebUiAssets> {
  const dir =
    webDir ?? join(dirname(fileURLToPath(import.meta.url)), "..", "web");
  const htmlTemplate = await readFile(join(dir, "index.html"), "utf8");
  const result = await Bun.build({
    entrypoints: [join(dir, "main.ts")],
    target: "browser",
    format: "esm",
  });
  if (!result.success) {
    const detail = result.logs.map((log) => log.message).join("; ");
    throw new Error(`failed to bundle WebUI: ${detail}`);
  }
  const output = result.outputs[0];
  if (output === undefined) {
    throw new Error("failed to bundle WebUI: no output produced");
  }
  return { htmlTemplate, javascript: await output.text() };
}
