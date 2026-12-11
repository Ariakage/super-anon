import type {
  AnonSettings,
  CreateSessionRequest,
  CreateSessionResponse,
  ModelEntry,
  ProtocolEvent,
  ReasoningEffort,
  SendMessageRequest,
  SendMessageResponse,
  WorkerRef,
} from "../protocol/index.ts";
import { REASONING_EFFORTS } from "../protocol/index.ts";
import type { MemoryRecordWire } from "../client/index.ts";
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
  getSettings(): Promise<{ settings: AnonSettings; path: string }>;
  saveSettings(settings: AnonSettings): Promise<{ settings: AnonSettings }>;
  listModels(): Promise<{
    models: readonly ModelEntry[];
    reachableModelIds: readonly string[];
    path: string;
  }>;
  upsertModel(entry: ModelEntry): Promise<ModelEntry>;
  deleteModel(id: string): Promise<{ deleted: boolean }>;
  listMemory(
    scope?: { kind: string; id: string },
  ): Promise<{ memories: readonly MemoryRecordWire[] }>;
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
  /** Cached server settings (loaded on init and after saves). */
  settings: AnonSettings | undefined = undefined;
  /** Cached registry listing from the admin API, when loaded. */
  modelsCache:
    | { models: readonly ModelEntry[]; reachableModelIds: readonly string[] }
    | undefined = undefined;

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
    // Best-effort settings/models cache for display and commands; the
    // TUI still works against a server without the admin API.
    try {
      const loaded = await this.#deps.client.getSettings();
      this.settings = loaded.settings;
    } catch {
      // Settings stay undefined; commands refetch on demand.
    }
    try {
      const listed = await this.#deps.client.listModels();
      this.modelsCache = {
        models: listed.models,
        reachableModelIds: listed.reachableModelIds,
      };
    } catch {
      // Models stay uncached; /models and popups refetch on demand.
    }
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

  /** Fetch and cache the server settings. */
  async loadSettings(): Promise<AnonSettings> {
    const loaded = await this.#deps.client.getSettings();
    this.settings = loaded.settings;
    this.#notify();
    return loaded.settings;
  }

  /** Save settings via the admin API and update the cache. */
  async saveSettings(next: AnonSettings): Promise<AnonSettings> {
    const saved = await this.#deps.client.saveSettings(next);
    this.settings = saved.settings;
    this.#notify();
    return saved.settings;
  }

  /** Fetch and cache the model registry listing. */
  async loadModels(): Promise<{
    models: readonly ModelEntry[];
    reachableModelIds: readonly string[];
  }> {
    const listed = await this.#deps.client.listModels();
    this.modelsCache = {
      models: listed.models,
      reachableModelIds: listed.reachableModelIds,
    };
    this.#notify();
    return this.modelsCache;
  }

  /** Upsert one registry entry via the admin API and update the cache. */
  async upsertModel(entry: ModelEntry): Promise<ModelEntry> {
    const saved = await this.#deps.client.upsertModel(entry);
    if (this.modelsCache !== undefined) {
      const models = this.modelsCache.models.filter((m) => m.id !== saved.id);
      models.push(saved);
      this.modelsCache = { ...this.modelsCache, models };
    }
    this.#notify();
    return saved;
  }

  async #currentSettings(): Promise<AnonSettings> {
    try {
      return await this.loadSettings();
    } catch {
      return this.settings ?? {};
    }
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
        case "model": {
          const target = args.trim();
          if (target === "") {
            const current = await this.#currentSettings();
            const listed = await this.loadModels().catch(() => this.modelsCache);
            const reachable = listed?.reachableModelIds ?? [];
            this.transcript.push({
              kind: "system",
              text: `router model: ${current.routerModel ?? "(not set)"}\nreachable: ${reachable.join(", ") || "(none — open /settings)"}`,
            });
            break;
          }
          const current = await this.#currentSettings();
          await this.saveSettings({ ...current, routerModel: target });
          this.transcript.push({
            kind: "system",
            text: `Router model set to ${target} (applies next run).`,
          });
          break;
        }
        case "settings": {
          const current = await this.#currentSettings();
          this.transcript.push({
            kind: "system",
            text: `router model: ${current.routerModel ?? "(not set)"}\ndefault effort: ${current.defaultEffort ?? "—"}\nper-model effort overrides: ${Object.keys(current.modelEfforts ?? {}).length}`,
          });
          break;
        }
        case "models": {
          const listed = await this.loadModels();
          const lines =
            listed.models.length === 0
              ? "(no registry entries — use /tag or /score to add one)"
              : listed.models
                  .map(
                    (m) =>
                      `- ${m.id}${m.tags?.length ? ` [${m.tags.join(", ")}]` : ""}${m.effort ? ` effort=${m.effort}` : ""}`,
                  )
                  .join("\n");
          this.transcript.push({ kind: "system", text: `Models:\n${lines}` });
          break;
        }
        case "effort": {
          const tokens = args.trim().split(/\s+/).filter((t) => t.length > 0);
          const first = tokens[0] ?? "";
          const second = tokens[1] ?? "";
          const valid = (v: string): v is ReasoningEffort =>
            (REASONING_EFFORTS as readonly string[]).includes(v);
          if (tokens.length === 1 && valid(first)) {
            const current = await this.#currentSettings();
            await this.saveSettings({ ...current, defaultEffort: first });
            this.transcript.push({
              kind: "system",
              text: `Default effort set to ${first} (applies next run).`,
            });
          } else if (tokens.length === 2 && valid(second)) {
            const current = await this.#currentSettings();
            await this.saveSettings({
              ...current,
              modelEfforts: { ...current.modelEfforts, [first]: second },
            });
            this.transcript.push({
              kind: "system",
              text: `Effort for ${first} set to ${second} (applies next run).`,
            });
          } else {
            this.transcript.push({
              kind: "system",
              text: "usage: /effort <level> or /effort <modelId> <level>",
            });
          }
          break;
        }
        case "tag": {
          const match = args.trim().match(/^(\S+)\s+(.+)$/);
          if (match === null) {
            this.transcript.push({
              kind: "system",
              text: "usage: /tag <modelId> <tag>",
            });
            break;
          }
          const modelId = match[1] ?? "";
          const tag = (match[2] ?? "").trim();
          const listed = await this.loadModels();
          const base = listed.models.find((m) => m.id === modelId) ?? { id: modelId };
          const tags = [...new Set([...(base.tags ?? []), tag])];
          await this.upsertModel({ ...base, tags });
          this.transcript.push({
            kind: "system",
            text: `Tagged ${modelId} with "${tag}".`,
          });
          break;
        }
        case "score": {
          const tokens = args.trim().split(/\s+/).filter((t) => t.length > 0);
          const value = tokens.length === 3 ? Number(tokens[2]) : Number.NaN;
          if (
            tokens.length !== 3 ||
            !Number.isFinite(value) ||
            value < 0 ||
            (tokens[2] ?? "").trim() === ""
          ) {
            this.transcript.push({
              kind: "system",
              text: "usage: /score <modelId> <benchmark> <value>",
            });
            break;
          }
          const modelId = tokens[0] ?? "";
          const benchmark = tokens[1] ?? "";
          const listed = await this.loadModels();
          const base = listed.models.find((m) => m.id === modelId) ?? { id: modelId };
          await this.upsertModel({
            ...base,
            benchmarks: { ...base.benchmarks, [benchmark]: value },
          });
          this.transcript.push({
            kind: "system",
            text: `Set ${benchmark} score of ${modelId} to ${value}.`,
          });
          break;
        }
        case "memory": {
          const response = await this.#deps.client.listMemory();
          const lines =
            response.memories.length === 0
              ? "(no memories)"
              : response.memories
                  .slice(0, 20)
                  .map(
                    (m) =>
                      `- ${m.id.slice(0, 8)} [${m.scopeKind}:${m.scopeId}] ${m.content.length > 120 ? m.content.slice(0, 120) : m.content}`,
                  )
                  .join("\n");
          this.transcript.push({ kind: "system", text: lines });
          break;
        }
        case "harness": {
          const current = await this.#currentSettings();
          const entries = Object.entries(current.acpHarnesses ?? {});
          const lines =
            entries.length === 0
              ? "(none configured — add acpHarnesses to settings.json)"
              : entries
                  .map(
                    ([name, cfg]) =>
                      `- ${name}: ${cfg.command.join(" ")} (permission=${cfg.permission ?? "deny"})`,
                  )
                  .join("\n");
          this.transcript.push({ kind: "system", text: `ACP harnesses:\n${lines}` });
          break;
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
