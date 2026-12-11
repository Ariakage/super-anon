/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { WebUiApp, type WebUiClient } from "../src/web/App.tsx";

const fakeClient: WebUiClient = {
  listSessions: async () => ({ sessions: [] }),
  createSession: async () => ({
    session: {
      id: "s-00000001",
      status: "active",
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
    },
  }),
  subscribeEvents: () => ({
    unsubscribe: async () => undefined,
  }),
  getSessionState: async () => ({
    session: {
      id: "s-00000001",
      status: "active",
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
    },
    busy: false,
    activeWorkItemIds: [],
  }),
  sendMessage: async () => ({ sessionId: "s-00000001" }),
  cancelSession: async () => ({ sessionId: "s-00000001", cancelled: false }),
};

describe("WebUiApp (React)", () => {
  test("server-renders the shell chrome in its empty initial state", () => {
    const html = renderToString(<WebUiApp client={fakeClient} />);
    // Sessions sidebar + new-session controls.
    expect(html).toContain("Sessions");
    expect(html).toContain("New session title (optional)");
    expect(html).toContain("New session");
    // Main column: no session selected yet, still connecting.
    expect(html).toContain("No session");
    expect(html).toContain("connecting");
    expect(html).toContain("(no workers)");
    // Composer.
    expect(html).toContain("Message the Router");
    expect(html).toContain("Send");
    expect(html).toContain("Cancel run");
    // Send stays disabled while there is no session.
    expect(html).toContain("disabled");
  });
});
