import type {
  CreateSessionRequest,
  CreateSessionResponse,
  ProtocolEvent,
  SendMessageRequest,
  SendMessageResponse,
  WorkerRef,
} from "../protocol/index.ts";

/** A single key press, already decoded from terminal bytes (see `terminal.ts`). */
export type TuiKey =
  | { type: "char"; text: string }
  | { type: "enter" }
  | { type: "backspace" }
  | { type: "ctrl-c" }
  | { type: "ctrl-l" }
  | { type: "other" };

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
 * `handleEvent`, keys through `handleKey`, and the current screen is the
 * deterministic `render()` output. Change listeners let a terminal driver
 * re-render without polling.
 */
export class TuiApp {
  sessionId: string | undefined = undefined;
  transcript: TranscriptLine[] = [];
  /** Worker views in insertion (first-seen) order. */
  workers: Map<string, WorkerView> = new Map();
  /** Streamed worker output, accumulated per worker; not shown in the transcript. */
  workerOutputs: Map<string, string> = new Map();
  input = "";
  busy = false;
  quit = false;
  status = "connecting";

  readonly #deps: TuiAppDeps;
  #subscription: { unsubscribe(): Promise<void> } | undefined = undefined;
  #listeners = new Set<() => void>();
  #submissionCounter = 0;
  #activeSubmissionId = 0;
  #completedSubmissions = new Set<number>();

  constructor(deps: TuiAppDeps) {
    this.#deps = deps;
  }

  /** Register an extra change listener; returns a function that removes it. */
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

  handleKey(key: TuiKey): void {
    switch (key.type) {
      case "char": {
        this.input += key.text;
        break;
      }
      case "backspace": {
        this.input = this.input.slice(0, -1);
        break;
      }
      case "ctrl-c": {
        this.quit = true;
        break;
      }
      case "ctrl-l": {
        break;
      }
      case "enter": {
        this.#submit();
        break;
      }
      case "other": {
        break;
      }
    }
    this.#notify();
  }

  /** Elapsed time for a worker; terminal workers freeze at their last update. */
  elapsedOf(worker: WorkerView): string {
    const terminal =
      worker.state === "done" || worker.state === "failed" || worker.state === "timed_out";
    const endMs = terminal ? worker.lastMs : this.#nowMs();
    return formatElapsed(endMs - worker.originMs);
  }

  /**
   * Render the screen as plain lines (no ANSI). Each line is truncated to
   * `width`. When `height >= 4`, at most `height` lines are returned: the
   * transcript is truncated from the top first.
   */
  render(width = 80, height = 24): string[] {
    const safeWidth = Math.max(0, Math.trunc(width));
    const safeHeight = Math.max(0, Math.trunc(height));
    if (safeHeight === 0) {
      return [];
    }
    const promptLine = `> ${this.input}`;
    const header = `anon — ${this.sessionId !== undefined ? this.sessionId.slice(0, 8) : "no session"} [${this.busy ? "running" : this.status}]`;
    const workerLines: string[] =
      this.workers.size === 0
        ? ["(no workers)"]
        : [...this.workers.values()].map(
            (worker) =>
              `* ${worker.workItemId.slice(0, 8)} ${worker.kind}${worker.harness ? `/${worker.harness}` : ""} ${worker.modelId ?? "-"} ${worker.state} ${this.elapsedOf(worker)}`,
          );
    const fixedLines = 1 + workerLines.length + 1 + 1;
    const transcriptCapacity = Math.max(0, safeHeight - fixedLines);
    const transcriptLines = (
      transcriptCapacity === 0
        ? []
        : this.transcript.slice(this.transcript.length - transcriptCapacity)
    ).map((line) => {
      if (line.kind === "user") {
        return `> ${line.text}`;
      }
      if (line.kind === "system") {
        return `# ${line.text}`;
      }
      return line.text;
    });
    let lines = [header, ...workerLines, "---", ...transcriptLines, promptLine];
    if (lines.length > safeHeight) {
      // Tiny heights: keep the header and the input prompt.
      lines = [...lines.slice(0, safeHeight - 1), promptLine];
    }
    return lines.map((line) => line.slice(0, safeWidth));
  }

  #submit(): void {
    if (this.busy || this.input.trim() === "" || this.sessionId === undefined) {
      return;
    }
    const sessionId = this.sessionId;
    const text = this.input;
    this.input = "";
    this.transcript.push({ kind: "user", text });
    this.busy = true;
    const submissionId = ++this.#submissionCounter;
    this.#activeSubmissionId = submissionId;

    let result: Promise<SendMessageResponse>;
    try {
      result = this.#deps.client.sendMessage(sessionId, { content: text });
    } catch (error) {
      this.#handleSendFailure(submissionId, error);
      return;
    }
    void result.then(
      () => {
        // Busy is normally cleared by assistant.completed. The server's
        // send awaits the run, so a resolution without a completion means
        // the run ended without one.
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
