import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProtocolEvent } from "../src/protocol/index.ts";
import { SessionService } from "../src/runtime/router/session-service.ts";
import type {
  RouterEventInput,
  SessionRunner,
} from "../src/runtime/router/types.ts";
import {
  SessionWatchdog,
  type ActiveRunSnapshot,
  type WatchdogDeps,
} from "../src/runtime/watchdog.ts";
import {
  startSessionServer,
  type RunningServer,
} from "../src/server/serve.ts";

const NOW = 100_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await sleep(5);
  }
  if (!condition()) {
    throw new Error(`timed out waiting for ${description}`);
  }
}

function snapshot(
  sessionId: string,
  startedAtMs: number,
  lastActivityMs: number,
): ActiveRunSnapshot {
  return { sessionId, startedAtMs, lastActivityMs };
}

interface Harness {
  watchdog: SessionWatchdog;
  decisions: { sessionId: string; summary: string }[];
  cancels: string[];
  logs: string[];
  order: string[];
}

function makeWatchdog(
  snapshots: readonly ActiveRunSnapshot[],
  options: {
    idleTimeoutMs?: number;
    maxRunMs?: number;
    intervalMs?: number;
    cancelImpl?: (sessionId: string) => unknown;
    listActiveRuns?: () => readonly ActiveRunSnapshot[];
  } = {},
): Harness {
  const decisions: Harness["decisions"] = [];
  const cancels: string[] = [];
  const logs: string[] = [];
  const order: string[] = [];
  const watchdog = new SessionWatchdog({
    idleTimeoutMs: options.idleTimeoutMs ?? 1000,
    maxRunMs: options.maxRunMs ?? 10_000,
    intervalMs: options.intervalMs ?? 30_000,
    listActiveRuns: options.listActiveRuns ?? ((): readonly ActiveRunSnapshot[] => snapshots),
    recordDecision: (sessionId, summary) => {
      decisions.push({ sessionId, summary });
      order.push(`decision:${sessionId}`);
      return true;
    },
    cancelRun: (sessionId) => {
      cancels.push(sessionId);
      order.push(`cancel:${sessionId}`);
      return options.cancelImpl?.(sessionId);
    },
    logger: (line) => {
      logs.push(line);
    },
  });
  return { watchdog, decisions, cancels, logs, order };
}

describe("SessionWatchdog.checkNow", () => {
  test("idle-expired run: decision recorded before cancel, id returned", async () => {
    const { watchdog, decisions, cancels, logs, order } = makeWatchdog([
      snapshot("idle-1", NOW - 1000, NOW - 2000),
    ]);

    const acted = await watchdog.checkNow(NOW);

    expect(acted).toEqual(["idle-1"]);
    expect(decisions).toEqual([
      {
        sessionId: "idle-1",
        summary: "Watchdog: cancelling stalled run (idle 2000ms)",
      },
    ]);
    expect(cancels).toEqual(["idle-1"]);
    expect(order).toEqual(["decision:idle-1", "cancel:idle-1"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("idle-1");
    expect(logs[0]).toContain("idle 2000ms");
  });

  test("maxRun-expired run with recent activity: cancelled with running reason", async () => {
    const { watchdog, decisions, cancels } = makeWatchdog([
      snapshot("long-1", NOW - 20_000, NOW - 500),
    ]);

    const acted = await watchdog.checkNow(NOW);

    expect(acted).toEqual(["long-1"]);
    expect(decisions).toEqual([
      {
        sessionId: "long-1",
        summary: "Watchdog: cancelling stalled run (running 20000ms)",
      },
    ]);
    expect(cancels).toEqual(["long-1"]);
  });

  test("both expired: the maxRun hard cap takes precedence over idle", async () => {
    const { watchdog, decisions } = makeWatchdog([
      snapshot("both-1", NOW - 20_000, NOW - 10_000),
    ]);

    await watchdog.checkNow(NOW);

    expect(decisions).toEqual([
      {
        sessionId: "both-1",
        summary: "Watchdog: cancelling stalled run (running 20000ms)",
      },
    ]);
  });

  test("fresh run is untouched", async () => {
    const { watchdog, decisions, cancels, logs } = makeWatchdog([
      snapshot("fresh-1", NOW - 1000, NOW - 100),
    ]);

    const acted = await watchdog.checkNow(NOW);

    expect(acted).toEqual([]);
    expect(decisions).toEqual([]);
    expect(cancels).toEqual([]);
    expect(logs).toEqual([]);
  });

  test("multiple runs: mixed fresh/stalled, exact thresholds trigger (>=), order kept", async () => {
    const { watchdog, decisions, cancels } = makeWatchdog([
      snapshot("fresh", NOW - 500, NOW - 100),
      snapshot("idle-edge", NOW - 1000, NOW - 1000),
      snapshot("max-edge", NOW - 10_000, NOW - 50),
    ]);

    const acted = await watchdog.checkNow(NOW);

    expect(acted).toEqual(["idle-edge", "max-edge"]);
    expect(cancels).toEqual(["idle-edge", "max-edge"]);
    expect(decisions).toEqual([
      {
        sessionId: "idle-edge",
        summary: "Watchdog: cancelling stalled run (idle 1000ms)",
      },
      {
        sessionId: "max-edge",
        summary: "Watchdog: cancelling stalled run (running 10000ms)",
      },
    ]);
  });

  test("defaults: idle timeout 600_000ms and max run 7_200_000ms", async () => {
    const decisions: { sessionId: string; summary: string }[] = [];
    const watchdog = new SessionWatchdog({
      listActiveRuns: (): readonly ActiveRunSnapshot[] => [
        snapshot("default-idle", NOW - 600_000, NOW - 600_000),
        snapshot("default-max", NOW - 7_200_000, NOW - 100),
      ],
      recordDecision: (sessionId, summary) => {
        decisions.push({ sessionId, summary });
        return true;
      },
      cancelRun: (): void => {},
    });

    const acted = await watchdog.checkNow(NOW);

    expect(acted).toEqual(["default-idle", "default-max"]);
    expect(decisions).toEqual([
      {
        sessionId: "default-idle",
        summary: "Watchdog: cancelling stalled run (idle 600000ms)",
      },
      {
        sessionId: "default-max",
        summary: "Watchdog: cancelling stalled run (running 7200000ms)",
      },
    ]);
  });

  test("a throwing cancel is logged with the session id only (no error content), id still collected", async () => {
    const { watchdog, decisions, logs } = makeWatchdog(
      [snapshot("boom-1", NOW - 1000, NOW - 2000)],
      {
        cancelImpl: (): never => {
          throw new Error("boom-secret-detail");
        },
      },
    );

    const acted = await watchdog.checkNow(NOW);

    expect(acted).toEqual(["boom-1"]);
    expect(decisions).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("boom-1");
    expect(logs[0]).not.toContain("boom-secret-detail");
    expect(logs[0]).not.toContain("idle");
  });

  test("a throwing listActiveRuns propagates to the caller", async () => {
    const watchdog = new SessionWatchdog({
      idleTimeoutMs: 1000,
      maxRunMs: 10_000,
      listActiveRuns: (): never => {
        throw new Error("list boom");
      },
      cancelRun: (): void => {},
      recordDecision: (): boolean => true,
    });

    await expect(watchdog.checkNow(NOW)).rejects.toThrow("list boom");
  });
});

describe("SessionWatchdog validation", () => {
  const baseDeps: WatchdogDeps = {
    listActiveRuns: (): readonly ActiveRunSnapshot[] => [],
    cancelRun: (): void => {},
    recordDecision: (): boolean => true,
  };

  test("thresholds must be finite numbers > 0 (TypeError otherwise)", () => {
    const invalid: Partial<WatchdogDeps>[] = [
      { idleTimeoutMs: 0 },
      { idleTimeoutMs: -1 },
      { idleTimeoutMs: Number.NaN },
      { idleTimeoutMs: Number.POSITIVE_INFINITY },
      { maxRunMs: 0 },
      { maxRunMs: -100 },
      { maxRunMs: Number.NaN },
      { intervalMs: 0 },
      { intervalMs: -1 },
      { intervalMs: Number.NaN },
    ];
    for (const overrides of invalid) {
      expect(() => new SessionWatchdog({ ...baseDeps, ...overrides })).toThrow(
        TypeError,
      );
    }
    expect(() => new SessionWatchdog(baseDeps)).not.toThrow();
    expect(
      () =>
        new SessionWatchdog({
          ...baseDeps,
          idleTimeoutMs: 1,
          maxRunMs: 1,
          intervalMs: 1,
        }),
    ).not.toThrow();
  });
});

describe("SessionWatchdog start/stop", () => {
  test("interval cancels stalled runs; stop() prevents further calls and is idempotent", async () => {
    const started = Date.now();
    const { watchdog, cancels } = makeWatchdog(
      [snapshot("stuck-1", started - 10_000, started - 10_000)],
      { idleTimeoutMs: 50, maxRunMs: 60_000, intervalMs: 5 },
    );

    watchdog.start();
    watchdog.start(); // idempotent while running
    await waitFor(() => cancels.length >= 1, "watchdog to cancel the stuck run");

    await watchdog.stop();
    await sleep(15); // let any in-flight check settle
    const settledCount = cancels.length;
    expect(settledCount).toBeGreaterThanOrEqual(1);

    await sleep(40);
    expect(cancels.length).toBe(settledCount);

    await watchdog.stop(); // idempotent
  });

  test("interval check failures are caught and logged, not thrown", async () => {
    const logs: string[] = [];
    const watchdog = new SessionWatchdog({
      idleTimeoutMs: 1000,
      intervalMs: 5,
      listActiveRuns: (): never => {
        throw new Error("list boom secret");
      },
      cancelRun: (): void => {},
      recordDecision: (): boolean => true,
      logger: (line) => {
        logs.push(line);
      },
    });

    watchdog.start();
    try {
      await waitFor(() => logs.length >= 1, "watchdog interval failure log");
      expect(logs.join("\n")).toContain("watchdog check failed");
      expect(logs.join("\n")).not.toContain("secret");
    } finally {
      await watchdog.stop();
    }
  });
});

describe("SessionService activity tracking (watchdog integration)", () => {
  test("listActiveRuns tracks busy runs and activity; recordSystemDecision publishes in sequence", async () => {
    const T0 = Date.parse("2026-12-11T12:00:00.000Z");
    let nowMs = T0;
    let counter = 0;

    let finishRun: (() => void) | undefined;
    let publishEvent: ((event: RouterEventInput) => void) | undefined;
    const hangingRunner: SessionRunner = (input) =>
      new Promise((resolve) => {
        publishEvent = (event): void => {
          input.sink.publish(event);
        };
        finishRun = (): void => {
          resolve({ status: "completed", text: "done", turns: 1, toolCalls: 0 });
        };
        input.signal?.addEventListener(
          "abort",
          () => {
            resolve({ status: "cancelled", text: "", turns: 1, toolCalls: 0 });
          },
          { once: true },
        );
      });

    const service = new SessionService({
      runner: hangingRunner,
      now: (): Date => new Date(nowMs),
      idFactory: (): string => `id-${++counter}`,
    });
    const { session } = await service.createSession();

    const events: ProtocolEvent[] = [];
    service.subscribe(session.id, (event) => {
      events.push(event);
    });

    const runStartedAt = T0 + 100;
    nowMs = runStartedAt;
    const sendPromise = service.sendMessage(session.id, { content: "hi" });
    if (publishEvent === undefined || finishRun === undefined) {
      throw new Error("expected the hanging runner to have been invoked");
    }
    const publish = publishEvent;
    const finish = finishRun;

    expect(service.listActiveRuns()).toEqual([
      {
        sessionId: session.id,
        startedAtMs: runStartedAt,
        lastActivityMs: runStartedAt,
      },
    ]);

    nowMs = T0 + 5100;
    publish({ type: "assistant.delta", text: "tick" });
    expect(service.listActiveRuns()).toEqual([
      {
        sessionId: session.id,
        startedAtMs: runStartedAt,
        lastActivityMs: T0 + 5100,
      },
    ]);

    expect(service.recordSystemDecision("missing-session", "nope")).toBe(false);
    expect(events).toHaveLength(1);

    nowMs = T0 + 7100;
    expect(service.recordSystemDecision(session.id, "Watchdog: test decision")).toBe(true);
    expect(service.listActiveRuns()).toEqual([
      {
        sessionId: session.id,
        startedAtMs: runStartedAt,
        lastActivityMs: T0 + 7100,
      },
    ]);

    expect(events.map((event) => event.type)).toEqual([
      "assistant.delta",
      "router.decision",
    ]);
    expect(events.map((event) => event.sequence)).toEqual([1, 2]);
    const decision = events[1];
    if (decision?.type !== "router.decision") {
      throw new Error("expected a router.decision event");
    }
    expect(decision.decision).toEqual({
      summary: "Watchdog: test decision",
      subtasks: [],
    });

    finish();
    await expect(sendPromise).resolves.toEqual({ sessionId: session.id });
    expect(service.listActiveRuns()).toEqual([]);
    expect((await service.getSessionState(session.id)).busy).toBe(false);
  });
});

const TOKEN = "watchdog-test-token";

function makeTempState(): { dir: string; stateFilePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "anon-watchdog-test-"));
  return { dir, stateFilePath: join(dir, "server.json") };
}

function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

function hangingRunner(): SessionRunner {
  return (input) =>
    new Promise((resolve) => {
      input.signal?.addEventListener(
        "abort",
        () => {
          resolve({ status: "cancelled", text: "", turns: 1, toolCalls: 0 });
        },
        { once: true },
      );
    });
}

type TrackedResponse =
  | { kind: "response"; response: Response }
  | { kind: "error"; error: unknown };

function track(promise: Promise<Response>): Promise<TrackedResponse> {
  return promise.then(
    (response): TrackedResponse => ({ kind: "response", response }),
    (error: unknown): TrackedResponse => ({ kind: "error", error }),
  );
}

async function createSessionViaHttp(server: RunningServer): Promise<string> {
  const response = await fetch(`${server.url}/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("session" in body)
  ) {
    throw new Error("expected a session in create response");
  }
  return (body as { session: { id: string } }).session.id;
}

function sendViaHttp(server: RunningServer, sessionId: string): Promise<Response> {
  return fetch(`${server.url}/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ content: "hang please" }),
  });
}

describe("startSessionServer watchdog wiring", () => {
  test("explicit watchdog options cancel a stalled run over HTTP", async () => {
    const { dir, stateFilePath } = makeTempState();
    const logs: string[] = [];
    const service = new SessionService({ runner: hangingRunner() });
    let server: RunningServer | undefined;
    try {
      server = await startSessionServer({
        port: 0,
        token: TOKEN,
        service,
        stateFilePath,
        webUi: false,
        logger: (line) => {
          logs.push(line);
        },
        watchdog: { idleTimeoutMs: 50, intervalMs: 5 },
      });
      const sessionId = await createSessionViaHttp(server);

      const tracked = track(sendViaHttp(server, sessionId));
      await waitFor(
        () => service.listActiveRuns().length === 1,
        "run to be in flight",
      );

      const raced = await Promise.race([
        tracked,
        sleep(1000).then(() => "timeout" as const),
      ]);
      if (raced === "timeout" || raced.kind !== "response") {
        throw new Error("expected the watchdog to cancel the stalled run");
      }
      expect(raced.response.status).toBe(200);
      expect(await raced.response.json()).toEqual({ sessionId });
      expect(service.listActiveRuns()).toEqual([]);
      expect(
        logs.some(
          (line) => line.includes(sessionId) && line.includes("idle"),
        ),
      ).toBe(true);
    } finally {
      await server?.stop();
      cleanupDir(dir);
    }
  });

  test("watchdog:false leaves a hanging runner hanging until cancelled via the API", async () => {
    const { dir, stateFilePath } = makeTempState();
    const service = new SessionService({ runner: hangingRunner() });
    let server: RunningServer | undefined;
    try {
      server = await startSessionServer({
        port: 0,
        token: TOKEN,
        service,
        stateFilePath,
        webUi: false,
        logger: (): void => {},
        watchdog: false,
      });
      const sessionId = await createSessionViaHttp(server);

      const tracked = track(sendViaHttp(server, sessionId));
      await waitFor(
        () => service.listActiveRuns().length === 1,
        "run to be in flight",
      );

      const raced = await Promise.race([
        tracked.then(() => "settled" as const),
        sleep(150).then(() => "timeout" as const),
      ]);
      expect(raced).toBe("timeout");

      const cancelResponse = await fetch(
        `${server.url}/sessions/${sessionId}/cancel`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${TOKEN}` },
        },
      );
      expect(cancelResponse.status).toBe(200);
      expect(await cancelResponse.json()).toEqual({
        sessionId,
        cancelled: true,
      });

      const settled = await tracked;
      if (settled.kind !== "response") {
        throw new Error("expected the send to settle after API cancel");
      }
      expect(settled.response.status).toBe(200);
      expect(await settled.response.json()).toEqual({ sessionId });
    } finally {
      await server?.stop();
      cleanupDir(dir);
    }
  });
});
