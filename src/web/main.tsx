/** @jsxImportSource react */
import { createRoot } from "react-dom/client";
import { SessionClient } from "../client/index.ts";
import { WebUiApp } from "./App.tsx";
import { applyThemePreference, readThemePreference } from "./theme.ts";
import "./styles.css";

/**
 * Browser entry point for the WebUI, bundled by Bun's native HTML
 * bundling from `index.html` and served by `anon serve`. The per-start
 * token arrives via the served page's JSON data block (`#anon-token`,
 * placeholder replaced per request by the server) or, for manual
 * debugging, a `?token=` query parameter.
 */

/** Parse the injected token JSON text (a JSON string literal). */
export function parseTokenJson(text: string | null | undefined): string {
  if (text === null || text === undefined || text.trim() === "") {
    return "";
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "string" ? parsed : "";
  } catch {
    return "";
  }
}

function pageToken(): string {
  // Primary channel: the JSON data block the server injects into the
  // page (an inline classic script would be blocked by our own CSP).
  const block = document.getElementById("anon-token");
  const fromBlock = parseTokenJson(block?.textContent);
  if (fromBlock.length > 0) {
    return fromBlock;
  }
  const injected: unknown = (globalThis as { __ANON_TOKEN__?: unknown }).__ANON_TOKEN__;
  if (typeof injected === "string" && injected.length > 0) {
    return injected;
  }
  return new URLSearchParams(window.location.search).get("token") ?? "";
}

/** Mounts the React WebUI on `#root`, rendering a startup error there
 *  (instead of crashing the page) when the client cannot be built. */
export function mountWebUi(): void {
  const rootElement = document.getElementById("root");
  if (rootElement === null) {
    throw new Error("WebUI root element #root is missing");
  }
  applyThemePreference(readThemePreference());
  const root = createRoot(rootElement);
  let client: SessionClient;
  try {
    client = new SessionClient({ baseUrl: location.origin, token: pageToken() });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    root.render(
      <div className="bg-neutral-950 p-3 font-mono text-sm text-neutral-200">
        {`failed to start: ${message}`}
      </div>,
    );
    return;
  }
  root.render(<WebUiApp client={client} />);
}

if (typeof document !== "undefined") {
  mountWebUi();
}
