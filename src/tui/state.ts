import type {
  CreateSessionRequest,
  CreateSessionResponse,
  ProtocolEvent,
  SendMessageRequest,
  SendMessageResponse,
  WorkerRef,
} from "../protocol/index.ts";
import { TUI_COMMANDS } from "./commands.ts";

/** Options accepted by {@link TuiSessionClient.subscribeEvents}. */
export interface TuiSubscribeEventsOptions {
  onError?: (error: unknown) => void;
  signal?: AbortSignal;
}

/**
 * The structural subset of the Session API client (`src/client/`) the TUI
 * needs. `SessionClient` satisfies this interface.
 */
export interface TuiSessionClient {
  createSession(request?: CreateSessionRequest): Promise<CreateSessionResponse>;
  listSessions(): Promise<{ sessions: readonly import("../protocol/index.ts").Session[] }>;
  cancelSession(
    sessionId: string,
  ): Promise<import("../protocol/index.ts").CancelSessionResponse>;
  sendMessage(
    sessionId: string,
    request: SendMessageRequest,
  ): Promise<SendMessageResponse>;
  subscribeEvents(
    sessionId: string,
    onEvent: (event: ProtocolEvent) => void,
    options?: TuiSubscribeEventsOptions,
  ): { unsubscribe(): Promise<void> };
}

export interface TranscriptLine {
  kind: "user" | "assistant" | "system";
  text: string;
}

export interface WorkerView {
  workItemId: string;
  kind: string;
  state: string;
  modelId?: string;
  harness?: string;
  originMs: number;
  lastMs: number;
}

export interface TuiAppDeps {
  client: TuiSessionClient;
  now?: () => Date;
  onChange?: () => void;
}

/** Format a millisecond duration as seconds with one decimal, clamped at `0.0s`. */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0.0s";
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.length > 0
  ) {
    return error.message;
  }
  return String(error);
}

/**
 * Pure TUI state machine: no terminal IO. Events arrive through
 * `handleEvent`; rendering (OpenTUI/React) subscribes to change
 * notifications. This is the same state the old hand-rolled driver
 * used, minus byte-level key decoding (OpenTUI owns the terminal).
 */
export class TuiApp {
  sessionId: string | undefined = undefined;
  transcript: TranscriptLine[] = [];
  /** Worker views in insertion (first-seen) order. */
  workers: Map<string, WorkerView> = new Map();
  /** Streamed worker output, accumulated per worker; not shown in the transcript. */
  workerOutputs: Map<string, string> = new Map();
  busy = false;
  status = "connecting";
  /** Whether folded system/tool lines render expanded (ctrl-o toggles). */
  expanded = false;

  readonly #deps: TuiAppDeps;
  #subscription: { unsubscribe(): Promise<void> } | undefined = undefined;
  #listeners = new Set<() => void>();
  #submissionCounter = 0;
  #activeSubmissionId = 0;
  #completedSubmissions = new Set<number>();

  constructor(deps: TuiAppDeps) {
    this.#deps = deps;
  }

  /** Register a change listener; returns a function that removes it. */
  addChangeListener(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => {
      this.#listeners.delete(fn);
    };
  }

  /** Create the TUI session, subscribe to its events, and become idle. */
  async init(): Promise<void> {
    const created = await this.#deps.client.createSession({ title: "TUI" });
    this.sessionId = created.session.id;
    this.#subscription = this.#deps.client.subscribeEvents(this.sessionId, (event) =>
      this.handleEvent(event),
    );
    this.status = "idle";
    this.#notify();
  }

  /** Unsubscribe from the session event stream, if subscribed. */
  async close(): Promise<void> {
    const subscription = this.#subscription;
    this.#subscription = undefined;
    if (subscription !== undefined) {
      await subscription.unsubscribe();
    }
  }

  toggleExpanded(): void {
    this.expanded = !this.expanded;
    this.#notify();
  }

  /** Start a fresh session in place of the current one (unsubscribe, reset, create, subscribe). */
  async newSession(): Promise<void> {
    const previous = this.#subscription;
    this.#subscription = undefined;
    if (previous !== undefined) {
      await previous.unsubscribe().catch(() => undefined);
    }
    this.transcript = [];
    this.workers.clear();
    this.workerOutputs.clear();
    this.busy = false;
    const created = await this.#deps.client.createSession({ title: "TUI" });
    this.sessionId = created.session.id;
    this.#subscription = this.#deps.client.subscribeEvents(this.sessionId, (event) =>
      this.handleEvent(event),
    );
    this.status = "idle";
    this.transcript.push({ kind: "system", text: "New session started." });
    this.#notify();
  }

  /**
   * Execute a palette/slash command by name (without slash).
   * Returns "quit" only for /quit; everything else is "handled"
   * (including unknown commands, which render a system line).
   * Never throws: failures surface as `[error] …` system lines.
   */
  async executeCommand(name: string, args: string): Promise<"handled" | "quit"> {
    void args;
    try {
      switch (name) {
        case "help": {
          const lines = TUI_COMMANDS.map((c) => `${c.name} — ${c.description}`);
          this.transcript.push({
            kind: "system",
            text: `Commands:\n${lines.join("\n")}`,
          });
          break;
        }
        case "new": {
          await this.newSession();
          return "handled";
        }
        case "sessions": {
          const response = await this.#deps.client.listSessions();
          const lines =
            response.sessions.length === 0
              ? "(no sessions)"
              : response.sessions
                  .map(
                    (s) =>
                      `- ${s.id.slice(0, 8)} ${s.title ?? "Session"} ${s.status}${
                        s.id === this.sessionId ? " (current)" : ""
                      }`,
                  )
                  .join("\n");
          this.transcript.push({ kind: "system", text: `Sessions:\n${lines}` });
          break;
        }
        case "status": {
          const active = [...this.workers.values()].filter(
            (w) => w.state === "queued" || w.state === "running",
          ).length;
          this.transcript.push({
            kind: "system",
            text: `session: ${this.sessionId ?? "-"}\nstatus: ${this.busy ? "running" : this.status}\nactive workers: ${active}\ncontext: ~${this.estimateContextTokens()} tok (est.)`,
          });
          break;
        }
        case "cancel": {
          if (this.sessionId === undefined) {
            this.transcript.push({ kind: "system", text: "no active session" });
            break;
          }
          const result = await this.#deps.client.cancelSession(this.sessionId);
          this.transcript.push({
            kind: "system",
            text: result.cancelled ? "cancelled" : "not running",
          });
          break;
        }
        case "clear": {
          this.transcript = [];
          break;
        }
        case "expand": {
          this.toggleExpanded();
          return "handled";
        }
        case "quit": {
          return "quit";
        }
        default: {
          this.transcript.push({
            kind: "system",
            text: `unknown command: /${name} (try /help)`,
          });
          break;
        }
      }
    } catch (error) {
      this.transcript.push({
        kind: "system",
        text: `[error] ${errorMessage(error)}`,
      });
    }
    this.#notify();
    return "handled";
  }

  /** Rough context estimate (chars/4 over the transcript) for the status bar. */
  estimateContextTokens(): number {
    let chars = 0;
    for (const line of this.transcript) {
      chars += line.text.length;
    }
    return Math.ceil(chars / 4);
  }

  handleEvent(event: ProtocolEvent): void {
    switch (event.type) {
      case "session.created": {
        if (this.sessionId === undefined) {
          this.sessionId = event.sessionId;
        }
        break;
      }
      case "assistant.delta": {
        const last: TranscriptLine | undefined =
          this.transcript[this.transcript.length - 1];
        if (last !== undefined && last.kind === "assistant") {
          last.text += event.text;
        } else {
          this.transcript.push({ kind: "assistant", text: event.text });
        }
        break;
      }
      case "assistant.completed": {
        // Events carry no submission id; a completion is attributed to the
        // latest submission.
        if (this.#activeSubmissionId > 0) {
          this.#completedSubmissions.add(this.#activeSubmissionId);
        }
        this.busy = false;
        if (event.finishReason !== undefined && event.finishReason !== "stop") {
          this.transcript.push({ kind: "system", text: `(${event.finishReason})` });
        }
        break;
      }
      case "router.decision": {
        this.transcript.push({
          kind: "system",
          text: `[router] ${event.decision.summary}`,
        });
        break;
      }
      case "model.selection": {
        this.transcript.push({
          kind: "system",
          text: `[model] ${event.selection.taskType} -> ${event.selection.pick ?? "-"} (${event.selection.reasons.join("; ")})`,
        });
        break;
      }
      case "worker.queued": {
        const atMs = this.#timestampMs(event.timestamp);
        const view: WorkerView = {
          workItemId: event.workItemId,
          kind: event.worker.kind,
          state: "queued",
          originMs: atMs,
          lastMs: atMs,
          ...(event.worker.harness !== undefined
            ? { harness: event.worker.harness }
            : {}),
          ...(event.modelId !== undefined ? { modelId: event.modelId } : {}),
        };
        this.workers.set(event.workItemId, view);
        break;
      }
      case "worker.started": {
        const atMs = this.#timestampMs(event.timestamp);
        const originMs = this.#timestampMs(event.startedAt, atMs);
        const view = this.#ensureWorker(event.workItemId, originMs);
        view.state = "running";
        view.originMs = originMs;
        view.lastMs = atMs;
        this.#applyWorkerRef(view, event.worker, event.modelId);
        break;
      }
      case "worker.output": {
        const atMs = this.#timestampMs(event.timestamp);
        const view = this.#ensureWorker(event.workItemId, atMs);
        view.state = "running";
        view.lastMs = atMs;
        const existing: string | undefined = this.workerOutputs.get(event.workItemId);
        this.workerOutputs.set(event.workItemId, (existing ?? "") + event.text);
        break;
      }
      case "worker.completed": {
        const atMs = this.#timestampMs(event.timestamp);
        const view = this.#ensureWorker(event.workItemId, atMs);
        view.state = "done";
        view.lastMs = atMs;
        break;
      }
      case "worker.failed": {
        const atMs = this.#timestampMs(event.timestamp);
        const view = this.#ensureWorker(event.workItemId, atMs);
        view.state = "failed";
        view.lastMs = atMs;
        break;
      }
      case "worker.timed_out": {
        const atMs = this.#timestampMs(event.timestamp);
        const view = this.#ensureWorker(event.workItemId, atMs);
        view.state = "timed_out";
        view.lastMs = atMs;
        break;
      }
      case "session.closed": {
        break;
      }
    }
    this.#notify();
  }

  /**
   * Submit one user message. Returns true when accepted (not busy, not
   * blank, session ready). Busy clears on `assistant.completed`, or
   * with a system line if the send settles without one.
   */
  submitText(text: string): boolean {
    if (this.busy || text.trim() === "" || this.sessionId === undefined) {
      return false;
    }
    const sessionId = this.sessionId;
    this.transcript.push({ kind: "user", text });
    this.busy = true;
    const submissionId = ++this.#submissionCounter;
    this.#activeSubmissionId = submissionId;

    let result: Promise<SendMessageResponse>;
    try {
      result = this.#deps.client.sendMessage(sessionId, { content: text });
    } catch (error) {
      this.#handleSendFailure(submissionId, error);
      this.#notify();
      return true;
    }
    this.#notify();
    void result.then(
      () => {
        if (this.#completedSubmissions.has(submissionId)) {
          return;
        }
        if (submissionId !== this.#activeSubmissionId) {
          return;
        }
        this.busy = false;
        this.transcript.push({
          kind: "system",
          text: "[run ended without completion]",
        });
        this.#notify();
      },
      (error: unknown) => {
        this.#handleSendFailure(submissionId, error);
      },
    );
    return true;
  }

  /** Elapsed time for a worker; terminal workers freeze at their last update. */
  elapsedOf(worker: WorkerView): string {
    const terminal =
      worker.state === "done" || worker.state === "failed" || worker.state === "timed_out";
    const endMs = terminal ? worker.lastMs : this.#nowMs();
    return formatElapsed(endMs - worker.originMs);
  }

  #handleSendFailure(submissionId: number, error: unknown): void {
    if (this.#completedSubmissions.has(submissionId)) {
      return;
    }
    if (submissionId !== this.#activeSubmissionId) {
      return;
    }
    this.busy = false;
    this.transcript.push({ kind: "system", text: `[error] ${errorMessage(error)}` });
    this.#notify();
  }

  #nowMs(): number {
    return this.#deps.now !== undefined ? this.#deps.now().getTime() : Date.now();
  }

  #timestampMs(value: string, fallbackMs?: number): number {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
    return fallbackMs ?? this.#nowMs();
  }

  #ensureWorker(workItemId: string, atMs: number): WorkerView {
    const existing: WorkerView | undefined = this.workers.get(workItemId);
    if (existing !== undefined) {
      return existing;
    }
    const view: WorkerView = {
      workItemId,
      kind: "unknown",
      state: "queued",
      originMs: atMs,
      lastMs: atMs,
    };
    this.workers.set(workItemId, view);
    return view;
  }

  #applyWorkerRef(view: WorkerView, worker: WorkerRef, modelId?: string): void {
    view.kind = worker.kind;
    if (worker.harness !== undefined) {
      view.harness = worker.harness;
    }
    if (modelId !== undefined) {
      view.modelId = modelId;
    }
  }

  #notify(): void {
    try {
      this.#deps.onChange?.();
    } finally {
      for (const listener of this.#listeners) {
        listener();
      }
    }
  }
}
