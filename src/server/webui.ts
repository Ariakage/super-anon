import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "bun-plugin-tailwind";

/**
 * WebUI assets for `anon serve`: the HTML entry (with the per-start
 * token placeholder the server replaces per request) plus every other
 * bundle output (JS/CSS chunks) keyed by basename, which the server
 * serves by basename so hashed chunk names from the HTML build work.
 * Server code reads `src/web/` by path (the server zone may not import
 * the web zone, 0013).
 */
export interface WebUiAssets {
  htmlTemplate: string;
  assets: Readonly<Record<string, { content: string; contentType: string }>>;
}

/** Placeholder in index.html replaced per-request with the JSON token. */
export const TOKEN_PLACEHOLDER = "__ANON_TOKEN_JSON__";

export function renderWebUiHtml(assets: WebUiAssets, token: string): string {
  return assets.htmlTemplate.replaceAll(TOKEN_PLACEHOLDER, JSON.stringify(token));
}

function contentTypeForBasename(name: string): string {
  if (name.endsWith(".js") || name.endsWith(".mjs")) {
    return "text/javascript";
  }
  if (name.endsWith(".css")) {
    return "text/css";
  }
  return "application/octet-stream";
}

function bundleFailureMessages(error: unknown): string[] {
  if (
    typeof error === "object" &&
    error !== null &&
    "errors" in error &&
    Array.isArray(error.errors) &&
    error.errors.length > 0
  ) {
    return error.errors.map((entry: unknown) =>
      entry instanceof Error ? entry.message : String(entry),
    );
  }
  if (error instanceof Error && error.message.length > 0) {
    return [error.message];
  }
  return [String(error)];
}

async function collectAssets(
  outputs: readonly Bun.BuildArtifact[],
): Promise<WebUiAssets["assets"]> {
  const assets: Record<string, { content: string; contentType: string }> = {};
  for (const output of outputs) {
    const name = basename(output.path);
    if (name.length === 0 || name.endsWith(".html")) {
      continue;
    }
    assets[name] = {
      content: await output.text(),
      contentType: contentTypeForBasename(name),
    };
  }
  return assets;
}

/**
 * Bundles the WebUI from `webDir`.
 *
 * Primary path: Bun's HTML entry (`index.html` referencing the TSX/TS
 * entry and CSS), which rewrites the served HTML to point at the
 * emitted chunk basenames; the HTML output becomes `htmlTemplate`
 * (token placeholder intact) and every other output becomes a named
 * asset. Bun hashes HTML-entry chunk names regardless of the `naming`
 * option, so asset names are collected from the actual outputs and
 * served by basename.
 *
 * Fallback path (used while `index.html` still references the legacy
 * absolute `/webui.js` bundle path, which an HTML build cannot
 * resolve): bundle the `main.tsx`/`main.ts` entry directly as JS and
 * read `index.html` verbatim as the template; the server maps
 * `/webui.js` to the JS asset for back-compat.
 */
export async function loadWebUiAssets(webDir?: string): Promise<WebUiAssets> {
  const dir =
    webDir ?? join(dirname(fileURLToPath(import.meta.url)), "..", "web");
  const failureLog: string[] = [];

  try {
    const result = await Bun.build({
      entrypoints: [join(dir, "index.html")],
      target: "browser",
      naming: "[name].[ext]",
      plugins: [tailwind],
    });
    if (result.success) {
      const htmlOutput = result.outputs.find(
        (output) =>
          output.type.startsWith("text/html") ||
          basename(output.path).endsWith(".html"),
      );
      if (htmlOutput !== undefined) {
        return {
          htmlTemplate: await htmlOutput.text(),
          assets: await collectAssets(result.outputs),
        };
      }
      failureLog.push("HTML bundle produced no HTML output");
    } else {
      failureLog.push(
        ...result.logs.map((log) => log.message).filter((m) => m.length > 0),
      );
    }
  } catch (error) {
    failureLog.push(...bundleFailureMessages(error));
  }

  const entry = ["main.tsx", "main.ts", "main.jsx", "main.js"]
    .map((name) => join(dir, name))
    .find((candidate) => existsSync(candidate));
  if (entry === undefined) {
    throw new Error(
      `failed to bundle WebUI: ${[...failureLog, "no main.tsx/main.ts entry found"].join("; ")}`,
    );
  }
  let htmlTemplate: string;
  try {
    htmlTemplate = await readFile(join(dir, "index.html"), "utf8");
  } catch (error) {
    failureLog.push(
      `could not read index.html template: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new Error(`failed to bundle WebUI: ${failureLog.join("; ")}`);
  }
  const result = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    naming: "[name].[ext]",
    plugins: [tailwind],
  });
  if (!result.success) {
    failureLog.push(
      ...result.logs.map((log) => log.message).filter((m) => m.length > 0),
    );
    throw new Error(`failed to bundle WebUI: ${failureLog.join("; ")}`);
  }
  if (result.outputs.length === 0) {
    failureLog.push("no output produced");
    throw new Error(`failed to bundle WebUI: ${failureLog.join("; ")}`);
  }
  return { htmlTemplate, assets: await collectAssets(result.outputs) };
}
