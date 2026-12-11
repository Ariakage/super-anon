import { describe, expect, test } from "bun:test";
import type { ProtocolEvent } from "../src/protocol/index.ts";
import {
  createFakeModelClient,
} from "../src/runtime/model-access/index.ts";
import type { ModelEndpoint } from "../src/runtime/model-access/index.ts";
import {
  createRouterRunner,
  SessionBusyError,
  SessionNotFoundError,
  SessionService,
} from "../src/runtime/router/index.ts";
import type { SessionRunner } from "../src/runtime/router/index.ts";
import { ToolRegistry } from "../src/runtime/tools/index.ts";

const fixedNow = (): Date => new Date("2026-12-11T12:00:00.000Z");
const fixedIso = "2026-12-11T12:00:00.000Z";

function idFactory(): () => string {
  let counter = 0;
  return () => {
    counter += 1;
    return `id-${counter}`;
  };
}

const stubRunner: SessionRunner = async (input) => {
  input.sink.publish({ type: "assistant.delta", text: "hi" });
  input.sink.publish({
    type: "assistant.completed",
    text: "hi",
    finishReason: "stop",
  });
  return { status: "completed", text: "hi", turns: 1, toolCalls: 0 };
};

function makeService(runner: SessionRunner = stubRunner): SessionService {
  return new SessionService({ runner, now: fixedNow, idFactory: idFactory() });
}

describe("SessionService", () => {
  test("create publishes session.created at sequence 0 and lists the session", async () => {
    const service = makeService();
    const { session } = await service.createSession({ title: "Test session" });

    expect(session).toEqual({
      id: "id-1",
      title: "Test session",
      status: "active",
      createdAt: fixedIso,
      updatedAt: fixedIso,
    });

    const events: ProtocolEvent[] = [];
    service.subscribe(session.id, (event) => {
      events.push(event);
    }, { replay: true });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "session.created",
      sessionId: session.id,
      sequence: 0,
      timestamp: fixedIso,
      title: "Test session",
    });
    const first = events[0];
    if (first !== undefined) {
      expect(first.eventId).toBe("id-2");
    }

    const listed = await service.listSessions();
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]?.id).toBe(session.id);

    const state = await service.getSessionState(session.id);
    expect(state.session.id).toBe(session.id);
    expect(state.busy).toBe(false);
    expect(state.activeWorkItemIds).toEqual([]);
  });

  test("send completes a run and events have monotonic sequences and injected ids/timestamps", async () => {
    const service = makeService();
    const { session } = await service.createSession({ title: "Chat" });

    const events: ProtocolEvent[] = [];
    service.subscribe(session.id, (event) => {
      events.push(event);
    });

    const response = await service.sendMessage(session.id, { content: "hello" });
    expect(response).toEqual({ sessionId: session.id });

    expect(events.map((event) => event.type)).toEqual([
      "assistant.delta",
      "assistant.completed",
    ]);
    expect(events.map((event) => event.sequence)).toEqual([1, 2]);
    for (const event of events) {
      expect(event.sessionId).toBe(session.id);
      expect(event.timestamp).toBe(fixedIso);
      expect(event.eventId).toMatch(/^id-\d+$/);
    }
    const completed = events[1];
    if (completed?.type === "assistant.completed") {
      expect(completed.text).toBe("hi");
      expect(completed.finishReason).toBe("stop");
    } else {
      throw new Error("expected assistant.completed as the second event");
    }

    const state = await service.getSessionState(session.id);
    expect(state.busy).toBe(false);
  });

  test("send to an unknown session rejects with SessionNotFoundError", async () => {
    const service = makeService();
    await expect(service.sendMessage("missing", { content: "hi" })).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
    await expect(service.getSessionState("missing")).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
    await expect(service.cancelSession("missing")).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
    expect(() =>
      service.subscribe("missing", () => {}),
    ).toThrow(SessionNotFoundError);
  });

  test("concurrent send while busy rejects, and cancel settles the hanging run as cancelled", async () => {
    const hangingRunner: SessionRunner = (input) =>
      new Promise((resolve) => {
        input.signal?.addEventListener(
          "abort",
          () => {
            resolve({ status: "cancelled", text: "", turns: 1, toolCalls: 0 });
          },
          { once: true },
        );
      });
    const service = makeService(hangingRunner);
    const { session } = await service.createSession();

    const firstSend = service.sendMessage(session.id, { content: "one" });
    const busyState = await service.getSessionState(session.id);
    expect(busyState.busy).toBe(true);

    await expect(service.sendMessage(session.id, { content: "two" })).rejects.toBeInstanceOf(
      SessionBusyError,
    );

    const cancel = await service.cancelSession(session.id);
    expect(cancel).toEqual({ sessionId: session.id, cancelled: true });

    const settled = await firstSend;
    expect(settled).toEqual({ sessionId: session.id });

    const after = await service.getSessionState(session.id);
    expect(after.busy).toBe(false);
  });

  test("cancel when idle reports cancelled:false", async () => {
    const service = makeService();
    const { session } = await service.createSession();
    const cancel = await service.cancelSession(session.id);
    expect(cancel).toEqual({ sessionId: session.id, cancelled: false });
  });

  test("subscribe delivers live events, unsubscribe stops them, replay delivers history first", async () => {
    const service = makeService();
    const { session } = await service.createSession({ title: "Live" });

    const live: ProtocolEvent[] = [];
    const unsubscribe = service.subscribe(session.id, (event) => {
      live.push(event);
    });

    await service.sendMessage(session.id, { content: "one" });
    expect(live.map((event) => event.type)).toEqual([
      "assistant.delta",
      "assistant.completed",
    ]);

    unsubscribe();
    await service.sendMessage(session.id, { content: "two" });
    expect(live).toHaveLength(2);

    const replayed: ProtocolEvent[] = [];
    service.subscribe(
      session.id,
      (event) => {
        replayed.push(event);
      },
      { replay: true },
    );
    expect(replayed.map((event) => event.sequence)).toEqual([0, 1, 2, 3, 4]);
    expect(replayed[0]?.type).toBe("session.created");

    await service.sendMessage(session.id, { content: "three" });
    expect(replayed).toHaveLength(7);
    expect(live).toHaveLength(2);
  });

  test("a throwing subscriber does not prevent other subscribers receiving events", async () => {
    const service = makeService();
    const { session } = await service.createSession();

    service.subscribe(session.id, () => {
      throw new Error("subscriber boom");
    });
    const received: ProtocolEvent[] = [];
    service.subscribe(session.id, (event) => {
      received.push(event);
    });

    const response = await service.sendMessage(session.id, { content: "hello" });
    expect(response).toEqual({ sessionId: session.id });
    expect(received.map((event) => event.type)).toEqual([
      "assistant.delta",
      "assistant.completed",
    ]);

    await service.sendMessage(session.id, { content: "again" });
    expect(received).toHaveLength(4);
  });

  test("a runner that throws clears busy state, rethrows, and the session stays usable", async () => {
    let calls = 0;
    const flakyRunner: SessionRunner = async (input) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("runner boom");
      }
      return stubRunner(input);
    };
    const service = makeService(flakyRunner);
    const { session } = await service.createSession();

    await expect(service.sendMessage(session.id, { content: "one" })).rejects.toThrow(
      "runner boom",
    );
    expect((await service.getSessionState(session.id)).busy).toBe(false);

    const response = await service.sendMessage(session.id, { content: "two" });
    expect(response).toEqual({ sessionId: session.id });
    expect((await service.getSessionState(session.id)).busy).toBe(false);
  });

  test("integration: send through createRouterRunner publishes the router output", async () => {
    const endpoint: ModelEndpoint = {
      baseUrl: "https://example.invalid",
      apiKey: "test-key",
      protocol: "openai-chat",
    };
    const modelClient = createFakeModelClient(() => [
      { type: "text_delta", text: "integrated" },
      { type: "done", finishReason: "stop" },
    ]);
    const runner = createRouterRunner({
      modelClient,
      endpoint,
      model: "fake-model",
      toolRegistry: new ToolRegistry(),
      now: fixedNow,
    });
    const service = makeService(runner);
    const { session } = await service.createSession();

    const events: ProtocolEvent[] = [];
    service.subscribe(session.id, (event) => {
      events.push(event);
    });

    const response = await service.sendMessage(session.id, { content: "go" });
    expect(response).toEqual({ sessionId: session.id });
    expect(events.map((event) => event.type)).toEqual([
      "assistant.delta",
      "assistant.completed",
    ]);
    const completed = events.find((event) => event.type === "assistant.completed");
    if (completed?.type === "assistant.completed") {
      expect(completed.text).toBe("integrated");
    } else {
      throw new Error("expected an assistant.completed event");
    }
    expect((await service.getSessionState(session.id)).busy).toBe(false);
  });
});
