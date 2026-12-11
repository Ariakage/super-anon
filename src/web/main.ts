import { SessionClient } from "../client/index.ts";
import type { Session } from "../protocol/index.ts";
import { WebUiState } from "./view.ts";

/**
 * Browser entry point for the WebUI (V1-18), bundled by Bun.build at
 * server start and served by `anon serve`. The per-start token arrives
 * via the served page (`window.__ANON_TOKEN__`, injected by the server)
 * or, for manual debugging, a `?token=` query parameter.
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

function mustElement<T extends HTMLElement>(id: string, ctor: new () => T): T {
  const element = document.getElementById(id);
  if (!(element instanceof ctor)) {
    throw new Error(`WebUI element #${id} is missing`);
  }
  return element;
}

export async function initWebUi(): Promise<void> {
  const token = pageToken();
  const client = new SessionClient({ baseUrl: window.location.origin, token });
  const state = new WebUiState();

  const sessionsEl = mustElement("sessions", HTMLDivElement);
  const workersEl = mustElement("workers", HTMLPreElement);
  const transcriptEl = mustElement("transcript", HTMLPreElement);
  const headingEl = mustElement("session-heading", HTMLHeadingElement);
  const statusEl = mustElement("status-line", HTMLDivElement);
  const titleInput = mustElement("session-title", HTMLInputElement);
  const messageInput = mustElement("message-input", HTMLInputElement);
  const newSessionBtn = mustElement("new-session-btn", HTMLButtonElement);
  const sendBtn = mustElement("send-btn", HTMLButtonElement);
  const cancelBtn = mustElement("cancel-btn", HTMLButtonElement);

  let unsubscribe: (() => Promise<void>) | undefined;

  function renderSessions(): void {
    sessionsEl.replaceChildren();
    for (const session of state.sessions) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent =
        session.id === state.selectedSessionId
          ? `▸ ${session.title ?? "Session"}`
          : (session.title ?? "Session");
      button.addEventListener("click", () => {
        void selectSession(session.id);
      });
      sessionsEl.appendChild(button);
    }
  }

  function renderDynamic(): void {
    transcriptEl.textContent = state.transcriptLines().join("\n");
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
    const workerLines = state.workerLines(Date.now());
    workersEl.textContent =
      workerLines.length > 0 ? workerLines.join("\n") : "(no workers)";
    headingEl.textContent = state.selectedSessionId
      ? `Session ${state.selectedSessionId.slice(0, 8)}`
      : "No session";
    statusEl.textContent = state.busy
      ? "running"
      : state.status;
    sendBtn.disabled = state.busy || state.selectedSessionId === undefined;
  }

  async function refreshSessions(): Promise<void> {
    const response = await client.listSessions();
    state.setSessions(response.sessions);
    renderSessions();
  }

  async function selectSession(sessionId: string): Promise<void> {
    if (unsubscribe !== undefined) {
      await unsubscribe();
      unsubscribe = undefined;
    }
    state.selectSession(sessionId);
    state.setStatus("live");
    const subscription = client.subscribeEvents(
      sessionId,
      (event) => {
        state.applyEvent(event);
        renderDynamic();
      },
      { replay: true },
    );
    unsubscribe = subscription.unsubscribe;
    renderSessions();
    renderDynamic();
    try {
      const sessionState = await client.getSessionState(sessionId);
      state.busy = sessionState.busy;
      renderDynamic();
    } catch {
      // The live subscription above is the source of truth; ignore.
    }
  }

  async function createSession(): Promise<void> {
    const title = titleInput.value.trim();
    const created = await client.createSession(
      title.length > 0 ? { title } : {},
    );
    titleInput.value = "";
    await refreshSessions();
    await selectSession(created.session.id);
  }

  async function sendMessage(): Promise<void> {
    const sessionId = state.selectedSessionId;
    const text = messageInput.value.trim();
    if (sessionId === undefined || text.length === 0 || state.busy) {
      return;
    }
    messageInput.value = "";
    state.noteUserText(text);
    renderDynamic();
    try {
      await client.sendMessage(sessionId, { content: text });
      // assistant.completed normally arrives over the socket first; give
      // it a brief chance to land before declaring the run incomplete.
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (state.busy) {
        state.endedWithoutCompletion();
      }
    } catch (error) {
      state.busy = false;
      state.addSystemLine(
        `[error] ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    renderDynamic();
  }

  newSessionBtn.addEventListener("click", () => {
    void createSession().catch((error: unknown) => {
      state.addSystemLine(
        `[error] ${error instanceof Error ? error.message : String(error)}`,
      );
      renderDynamic();
    });
  });
  sendBtn.addEventListener("click", () => {
    void sendMessage();
  });
  cancelBtn.addEventListener("click", () => {
    const sessionId = state.selectedSessionId;
    if (sessionId !== undefined) {
      void client.cancelSession(sessionId).catch(() => undefined);
    }
  });
  messageInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      void sendMessage();
    }
  });

  setInterval(() => {
    renderDynamic();
  }, 1000);

  await refreshSessions();
  const first: Session | undefined = state.sessions[0];
  if (first !== undefined) {
    await selectSession(first.id);
  } else {
    state.setStatus("no sessions — create one");
    renderDynamic();
  }
}

if (typeof document !== "undefined") {
  void initWebUi().catch((error: unknown) => {
    const statusEl = document.getElementById("status-line");
    if (statusEl !== null) {
      statusEl.textContent = `failed to start: ${error instanceof Error ? error.message : String(error)}`;
    }
  });
}
