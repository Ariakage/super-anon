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
  getSettings: async () => ({ settings: { routerModel: "m1" }, path: "/x/settings.json" }),
  saveSettings: async (settings) => ({ settings }),
  listModels: async () => ({ models: [], reachableModelIds: ["m1"], path: "/x/models.json" }),
  upsertModel: async (entry) => entry,
  deleteModel: async () => ({ deleted: true }),
  getChannels: async () => ({
    status: {
      telegram: { configured: false },
      lark: { configured: false },
    },
    path: "/x/channels.json",
  }),
  saveChannels: async () => ({
    status: {
      telegram: { configured: false },
      lark: { configured: false },
    },
  }),
};

describe("WebUiApp (React)", () => {
  test("server-renders the home dashboard and navigation in its empty initial state", () => {
    const html = renderToString(<WebUiApp client={fakeClient} />);
    // Left navigation across all pages.
    expect(html).toContain("Home");
    expect(html).toContain("Chat");
    expect(html).toContain("Models");
    expect(html).toContain("Routing");
    expect(html).toContain("Channels");
    // Home dashboard cards.
    expect(html).toContain("Welcome to anon");
    expect(html).toContain("Talk to the Router");
    expect(html).toContain("Router model, reasoning effort");
    expect(html).toContain("Telegram and Lark credentials");
    // Nav footer status (session list is empty pre-effect).
    expect(html).toContain("sessions:");
    expect(html).toContain("connecting");
  });

  test("renders the theme segmented control with Auto pressed by default", () => {
    const html = renderToString(<WebUiApp client={fakeClient} />);
    expect(html).toContain("aria-label=\"Theme\"");
    expect(html).toContain(">Auto<");
    expect(html).toContain(">Light<");
    expect(html).toContain(">Dark<");
    expect(html).toContain('aria-pressed="true"');
    // Auto (system) is the default pressed option: it is the only
    // button rendered pressed, and it carries the Auto label.
    const pressed = [
      ...html.matchAll(/<button[^>]*aria-pressed="true"[^>]*>([^<]*)<\/button>/g),
    ].map((match) => match[1]);
    expect(pressed).toEqual(["Auto"]);
  });
});
