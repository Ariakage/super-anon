import type {
  CancelSessionResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  GetSessionStateResponse,
  ListSessionsResponse,
  ProtocolEvent,
  SendMessageRequest,
  SendMessageResponse,
  Session,
} from "../../protocol/index.ts";
import type { MemoryScope } from "./memory-hooks.ts";
import type {
  RouterEventInput,
  SessionRunner,
} from "./types.ts";

/** Raised when an operation names a session that does not exist. */
export class SessionNotFoundError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Unknown session: "${sessionId}"`);
    this.name = "SessionNotFoundError";
    this.sessionId = sessionId;
  }
}

/** Raised when a message is sent to a session with a run in progress. */
export class SessionBusyError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Session "${sessionId}" is busy`);
    this.name = "SessionBusyError";
    this.sessionId = sessionId;
  }
}

export interface SessionServiceDeps {
  runner: SessionRunner;
  now?: () => Date;
  idFactory?: () => string;
}

export type SessionEventHandler = (event: ProtocolEvent) => void;

interface StoredSession {
  session: Session;
  events: ProtocolEvent[];
  subscribers: Set<SessionEventHandler>;
  nextSequence: number;
  busy: boolean;
  controller: AbortController | null;
  /** Work item ids between their queued/started and terminal events, in insertion order. */
  activeWorkItemIds: Set<string>;
  /** Epoch ms when the current run started; `undefined` while idle. */
  runStartedAtMs: number | undefined;
  /** Epoch ms of the most recent publish (or creation/run start). */
  lastActivityMs: number;
}

type PublishPayload =
  | { type: "session.created"; title?: string }
  | RouterEventInput;

/**
 * The in-process Session API (0011): sessions, one active run at a
 * time per session, cancellation, and a per-session event log with
 * subscriptions. Runner output reaches subscribers only as events;
 * `sendMessage` settles once the run ends, whatever its status.
 */
export class SessionService {
  readonly #runner: SessionRunner;
  readonly #now: () => Date;
  readonly #idFactory: () => string;
  readonly #sessions = new Map<string, StoredSession>();

  constructor(deps: SessionServiceDeps) {
    if (typeof deps.runner !== "function") {
      throw new TypeError("SessionService runner must be a function");
    }
    this.#runner = deps.runner;
    this.#now = deps.now ?? (() => new Date());
    this.#idFactory = deps.idFactory ?? (() => crypto.randomUUID());
  }

  async createSession(
    request?: CreateSessionRequest,
  ): Promise<CreateSessionResponse> {
    const createdAt = this.#now();
    const timestamp = createdAt.toISOString();
    const session: Session = {
      id: this.#idFactory(),
      ...(request?.title !== undefined ? { title: request.title } : {}),
      status: "active",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const record: StoredSession = {
      session,
      events: [],
      subscribers: new Set(),
      nextSequence: 0,
      busy: false,
      controller: null,
      activeWorkItemIds: new Set<string>(),
      runStartedAtMs: undefined,
      lastActivityMs: createdAt.getTime(),
    };
    this.#sessions.set(session.id, record);
    this.#publish(
      record,
      session.title !== undefined
        ? { type: "session.created", title: session.title }
        : { type: "session.created" },
    );
    return { session: { ...record.session } };
  }

  async listSessions(): Promise<ListSessionsResponse> {
    return {
      sessions: [...this.#sessions.values()].map((record) => ({ ...record.session })),
    };
  }

  async sendMessage(
    sessionId: string,
    request: SendMessageRequest,
    options?: { signal?: AbortSignal; memoryScope?: MemoryScope },
  ): Promise<SendMessageResponse> {
    const record = this.#requireSession(sessionId);
    if (record.busy) {
      throw new SessionBusyError(sessionId);
    }

    const controller = new AbortController();
    const onCallerAbort = (): void => {
      controller.abort();
    };
    const callerSignal = options?.signal;
    if (callerSignal !== undefined) {
      if (callerSignal.aborted) {
        controller.abort();
      } else {
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    record.busy = true;
    record.controller = controller;
    const runStartedAtMs = this.#now().getTime();
    record.runStartedAtMs = runStartedAtMs;
    record.lastActivityMs = runStartedAtMs;
    try {
      await this.#runner({
        sessionId,
        userText: request.content,
        signal: controller.signal,
        ...(options?.memoryScope !== undefined
          ? { memoryScope: options.memoryScope }
          : {}),
        sink: {
          publish: (event: RouterEventInput): void => {
            this.#publish(record, event);
          },
        },
      });
      return { sessionId };
    } finally {
      record.busy = false;
      record.controller = null;
      record.runStartedAtMs = undefined;
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }

  async cancelSession(sessionId: string): Promise<CancelSessionResponse> {
    const record = this.#requireSession(sessionId);
    if (record.controller !== null) {
      record.controller.abort();
      return { sessionId, cancelled: true };
    }
    return { sessionId, cancelled: false };
  }

  async getSessionState(sessionId: string): Promise<GetSessionStateResponse> {
    const record = this.#requireSession(sessionId);
    return {
      session: { ...record.session },
      busy: record.busy,
      activeWorkItemIds: [...record.activeWorkItemIds],
    };
  }

  /**
   * Snapshot of busy sessions in creation order, for the watchdog
   * (V2-04). Idle sessions are omitted.
   */
  listActiveRuns(): readonly {
    sessionId: string;
    startedAtMs: number;
    lastActivityMs: number;
  }[] {
    const runs: { sessionId: string; startedAtMs: number; lastActivityMs: number }[] =
      [];
    for (const record of this.#sessions.values()) {
      if (!record.busy || record.runStartedAtMs === undefined) {
        continue;
      }
      runs.push({
        sessionId: record.session.id,
        startedAtMs: record.runStartedAtMs,
        lastActivityMs: record.lastActivityMs,
      });
    }
    return runs;
  }

  /**
   * Publish a system `router.decision` through the same path as runner
   * events. Returns `false` for an unknown session instead of throwing,
   * so unattended callers (the watchdog) can fire and forget.
   */
  recordSystemDecision(sessionId: string, summary: string): boolean {
    const record = this.#sessions.get(sessionId);
    if (record === undefined) {
      return false;
    }
    this.#publish(record, {
      type: "router.decision",
      decision: { summary, subtasks: [] },
    });
    return true;
  }

  subscribe(
    sessionId: string,
    handler: SessionEventHandler,
    options?: { replay?: boolean },
  ): () => void {
    const record = this.#requireSession(sessionId);
    if (options?.replay === true) {
      for (const event of [...record.events]) {
        try {
          handler(event);
        } catch {
          // Isolate a throwing subscriber from replay and publishing.
        }
      }
    }
    record.subscribers.add(handler);
    return () => {
      record.subscribers.delete(handler);
    };
  }

  #requireSession(sessionId: string): StoredSession {
    const record = this.#sessions.get(sessionId);
    if (record === undefined) {
      throw new SessionNotFoundError(sessionId);
    }
    return record;
  }

  /**
   * The single internal publish path: session creation, the per-run
   * sink, and `recordSystemDecision` all funnel through here, so every
   * event gets the envelope/sequencing, updates activity tracking for
   * the watchdog, and notifies subscribers the same way.
   */
  #publish(record: StoredSession, payload: PublishPayload): void {
    const publishedAt = this.#now();
    const timestamp = publishedAt.toISOString();
    record.lastActivityMs = publishedAt.getTime();
    const envelope = {
      eventId: this.#idFactory(),
      sessionId: record.session.id,
      sequence: record.nextSequence,
      timestamp,
    };
    record.nextSequence += 1;

    // Track active work items for getSessionState: queued/started add
    // the id, terminal events remove it. Set order is insertion order.
    switch (payload.type) {
      case "worker.queued":
      case "worker.started":
        record.activeWorkItemIds.add(payload.workItemId);
        break;
      case "worker.completed":
      case "worker.failed":
      case "worker.timed_out":
        record.activeWorkItemIds.delete(payload.workItemId);
        break;
      default:
        break;
    }

    let event: ProtocolEvent;
    switch (payload.type) {
      case "session.created":
        event = {
          ...envelope,
          type: "session.created",
          ...(payload.title !== undefined ? { title: payload.title } : {}),
        };
        break;
      case "assistant.delta":
        event = { ...envelope, type: "assistant.delta", text: payload.text };
        break;
      case "assistant.completed":
        event = {
          ...envelope,
          type: "assistant.completed",
          text: payload.text,
          ...(payload.finishReason !== undefined
            ? { finishReason: payload.finishReason }
            : {}),
        };
        break;
      case "router.decision":
        event = { ...envelope, type: "router.decision", decision: payload.decision };
        break;
      case "model.selection":
        event = { ...envelope, type: "model.selection", selection: payload.selection };
        break;
      case "worker.queued":
        event = {
          ...envelope,
          type: "worker.queued",
          workItemId: payload.workItemId,
          worker: payload.worker,
          ...(payload.modelId !== undefined ? { modelId: payload.modelId } : {}),
        };
        break;
      case "worker.started":
        event = {
          ...envelope,
          type: "worker.started",
          workItemId: payload.workItemId,
          worker: payload.worker,
          ...(payload.modelId !== undefined ? { modelId: payload.modelId } : {}),
          startedAt: payload.startedAt,
        };
        break;
      case "worker.output":
        event = {
          ...envelope,
          type: "worker.output",
          workItemId: payload.workItemId,
          text: payload.text,
        };
        break;
      case "worker.completed":
        event = {
          ...envelope,
          type: "worker.completed",
          workItemId: payload.workItemId,
          report: payload.report,
        };
        break;
      case "worker.failed":
        event = {
          ...envelope,
          type: "worker.failed",
          workItemId: payload.workItemId,
          failure: payload.failure,
        };
        break;
      case "worker.timed_out":
        event = {
          ...envelope,
          type: "worker.timed_out",
          workItemId: payload.workItemId,
          failure: payload.failure,
        };
        break;
    }

    record.session.updatedAt = timestamp;
    record.events.push(event);
    for (const handler of [...record.subscribers]) {
      try {
        handler(event);
      } catch {
        // One throwing subscriber must not break publishing or others.
      }
    }
  }
}
