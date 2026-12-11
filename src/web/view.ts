import type {
  ModelRankingEntry,
  ProtocolEvent,
  RouterSubtask,
  Session,
  WorkerRef,
} from "../protocol/index.ts";

/**
 * DOM-free view model for the WebUI (V1-18): session list, transcript,
 * the live Worker panel, and the data the Routing page draws (model
 * selections, Router decisions, Worker outcomes, and a bounded event
 * stream). `src/web/main.tsx` wires this to the DOM; keeping the state
 * logic here makes it testable without a browser.
 */
export interface TranscriptLine {
  kind: "user" | "assistant" | "system";
  text: string;
}

/** One model-picker decision, kept for the routing diagram. */
export interface SelectionView {
  taskType: string;
  workItemId?: string;
  pick?: string;
  ranking: readonly ModelRankingEntry[];
  reasons: readonly string[];
  atMs: number;
}

/** One Router decision: its summary and the subtasks it dispatched. */
export interface DecisionView {
  summary: string;
  subtasks: readonly RouterSubtask[];
  atMs: number;
}

export type FeedKind = "you" | "session" | "router" | "select" | "worker" | "answer";
export type FeedTone = "neutral" | "accent" | "ok" | "warn" | "err";

/** One line of the Routing page's live event stream. */
export interface FeedEntry {
  sequence: number;
  atMs: number;
  kind: FeedKind;
  tone: FeedTone;
  text: string;
  workItemId?: string;
}

/** A finished Worker's report or failure, kept for the routing graph. */
export interface WorkerOutcome {
  summary: string;
  errors: readonly string[];
  failure?: { kind: string; message: string };
  atMs: number;
}

const MAX_SELECTIONS = 24;
const MAX_DECISIONS = 12;
const MAX_FEED = 80;
const ANSWER_TAIL_CHARS = 400;

export interface WorkerView {
  workItemId: string;
  kind: string;
  harness?: string;
  modelId?: string;
  state: string;
  originMs: number;
  lastMs: number;
}

/** One Worker as a panel row; `elapsed` is frozen once the Worker ends. */
export interface WorkerRow {
  workItemId: string;
  kindLabel: string;
  modelId: string | undefined;
  state: string;
  elapsed: string;
}

export function formatElapsed(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/** Flattens text to one line and clips it, for single-line stream rows. */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function timestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function workerLabel(worker: WorkerRef): string {
  return worker.harness !== undefined ? `${worker.kind}/${worker.harness}` : worker.kind;
}

export class WebUiState {
  sessions: Session[] = [];
  selectedSessionId: string | undefined;
  transcript: TranscriptLine[] = [];
  workers: Map<string, WorkerView> = new Map();
  workerOutputs: Map<string, string> = new Map();
  /** Recent model selections, oldest first (routing diagram). */
  selections: SelectionView[] = [];
  /** Recent Router decisions, oldest first (routing graph). */
  decisions: DecisionView[] = [];
  /** Routing events as they arrive, oldest first (live stream). */
  feed: FeedEntry[] = [];
  /** Tail of the Router's streamed answer, and when it last moved. */
  answerTail = "";
  answerAtMs = 0;
  /** Reports and failures of finished Workers, by work item id. */
  workerOutcomes: Map<string, WorkerOutcome> = new Map();
  busy = false;
  status = "connecting";
  /** Sequence for locally noted entries (the user's message, a run that
   *  ended without completion); negative so it never collides with events. */
  private localSequence = 0;

  setSessions(sessions: readonly Session[]): void {
    this.sessions = [...sessions];
  }

  selectSession(sessionId: string): void {
    this.selectedSessionId = sessionId;
    this.transcript = [];
    this.workers.clear();
    this.workerOutputs.clear();
    this.workerOutcomes.clear();
    this.selections = [];
    this.decisions = [];
    this.feed = [];
    this.answerTail = "";
    this.answerAtMs = 0;
    this.busy = false;
  }

  setStatus(status: string): void {
    this.status = status;
  }

  noteUserText(text: string): void {
    this.transcript.push({ kind: "user", text });
    this.busy = true;
    this.pushLocal("you", "accent", `message · ${oneLine(text, 72)}`);
  }

  addSystemLine(text: string): void {
    this.transcript.push({ kind: "system", text });
  }

  endedWithoutCompletion(): void {
    this.busy = false;
    this.addSystemLine("[run ended without completion]");
    this.pushLocal("answer", "warn", "run ended without completion");
  }

  private pushFeed(entry: FeedEntry): void {
    this.feed.push(entry);
    if (this.feed.length > MAX_FEED) {
      this.feed.splice(0, this.feed.length - MAX_FEED);
    }
  }

  private pushEvent(
    event: ProtocolEvent,
    kind: FeedKind,
    tone: FeedTone,
    text: string,
    workItemId?: string,
  ): void {
    this.pushFeed({
      sequence: event.sequence,
      atMs: timestampMs(event.timestamp),
      kind,
      tone,
      text,
      ...(workItemId !== undefined ? { workItemId } : {}),
    });
  }

  private pushLocal(kind: FeedKind, tone: FeedTone, text: string): void {
    this.localSequence -= 1;
    this.pushFeed({ sequence: this.localSequence, atMs: Date.now(), kind, tone, text });
  }

  applyEvent(event: ProtocolEvent): void {
    switch (event.type) {
      case "assistant.delta": {
        const last = this.transcript[this.transcript.length - 1];
        if (last?.kind === "assistant") {
          last.text += event.text;
        } else {
          this.transcript.push({ kind: "assistant", text: event.text });
        }
        this.answerTail = (this.answerTail + event.text).slice(-ANSWER_TAIL_CHARS);
        this.answerAtMs = timestampMs(event.timestamp);
        break;
      }
      case "assistant.completed": {
        this.busy = false;
        const stopped = event.finishReason === undefined || event.finishReason === "stop";
        if (!stopped) {
          this.addSystemLine(`(${event.finishReason})`);
        }
        this.pushEvent(
          event,
          "answer",
          stopped ? "ok" : "warn",
          `answer completed · ${event.text.length} chars${stopped ? "" : ` · ${event.finishReason}`}`,
        );
        break;
      }
      case "router.decision": {
        this.addSystemLine(`[router] ${event.decision.summary}`);
        this.decisions.push({
          summary: event.decision.summary,
          subtasks: event.decision.subtasks,
          atMs: timestampMs(event.timestamp),
        });
        if (this.decisions.length > MAX_DECISIONS) {
          this.decisions.splice(0, this.decisions.length - MAX_DECISIONS);
        }
        const subtasks = event.decision.subtasks.length;
        this.pushEvent(
          event,
          "router",
          "accent",
          `${oneLine(event.decision.summary, 96)}${subtasks > 0 ? ` · ${plural(subtasks, "subtask")}` : ""}`,
        );
        break;
      }
      case "model.selection": {
        const reasons = event.selection.reasons.join("; ") || "no reasons";
        this.addSystemLine(
          `[model] ${event.selection.taskType} -> ${event.selection.pick ?? "-"} (${reasons})`,
        );
        this.selections.push({
          taskType: event.selection.taskType,
          ...(event.selection.workItemId !== undefined
            ? { workItemId: event.selection.workItemId }
            : {}),
          ...(event.selection.pick !== undefined ? { pick: event.selection.pick } : {}),
          ranking: event.selection.ranking,
          reasons: event.selection.reasons,
          atMs: timestampMs(event.timestamp),
        });
        if (this.selections.length > MAX_SELECTIONS) {
          this.selections.splice(0, this.selections.length - MAX_SELECTIONS);
        }
        const pick = event.selection.pick;
        const ranked = event.selection.ranking.find((entry) => entry.modelId === pick);
        const detail =
          ranked !== undefined
            ? ` (#${ranked.rank}${ranked.score !== undefined ? ` · ${ranked.score.toFixed(3)}` : ""})`
            : "";
        const item =
          event.selection.workItemId !== undefined
            ? ` · ${shortId(event.selection.workItemId)}`
            : "";
        this.pushEvent(
          event,
          "select",
          "accent",
          `${event.selection.taskType} → ${pick ?? "no pick"}${detail}${item}`,
        );
        break;
      }
      case "worker.queued": {
        this.workers.set(event.workItemId, {
          workItemId: event.workItemId,
          kind: event.worker.kind,
          ...(event.worker.harness !== undefined ? { harness: event.worker.harness } : {}),
          ...(event.modelId !== undefined ? { modelId: event.modelId } : {}),
          state: "queued",
          originMs: timestampMs(event.timestamp),
          lastMs: timestampMs(event.timestamp),
        });
        this.pushEvent(
          event,
          "worker",
          "neutral",
          `${shortId(event.workItemId)} queued · ${workerLabel(event.worker)} · ${event.modelId ?? "model —"}`,
          event.workItemId,
        );
        break;
      }
      case "worker.started": {
        this.workers.set(event.workItemId, {
          workItemId: event.workItemId,
          kind: event.worker.kind,
          ...(event.worker.harness !== undefined ? { harness: event.worker.harness } : {}),
          ...(event.modelId !== undefined ? { modelId: event.modelId } : {}),
          state: "running",
          originMs: timestampMs(event.startedAt),
          lastMs: timestampMs(event.timestamp),
        });
        this.pushEvent(
          event,
          "worker",
          "accent",
          `${shortId(event.workItemId)} started · ${workerLabel(event.worker)} · ${event.modelId ?? "model —"}`,
          event.workItemId,
        );
        break;
      }
      case "worker.output": {
        const worker = this.workers.get(event.workItemId);
        if (worker !== undefined) {
          worker.state = "running";
          worker.lastMs = timestampMs(event.timestamp);
        }
        this.workerOutputs.set(
          event.workItemId,
          (this.workerOutputs.get(event.workItemId) ?? "") + event.text,
        );
        break;
      }
      case "worker.completed":
      case "worker.failed":
      case "worker.timed_out": {
        const worker = this.workers.get(event.workItemId);
        if (worker !== undefined) {
          worker.state =
            event.type === "worker.completed"
              ? "done"
              : event.type === "worker.failed"
                ? "failed"
                : "timed_out";
          worker.lastMs = timestampMs(event.timestamp);
        }
        const atMs = timestampMs(event.timestamp);
        const id = shortId(event.workItemId);
        if (event.type === "worker.completed") {
          this.workerOutcomes.set(event.workItemId, {
            summary: event.report.summary,
            errors: event.report.errors,
            atMs,
          });
          this.pushEvent(
            event,
            "worker",
            "ok",
            `${id} done · ${oneLine(event.report.summary, 96)}`,
            event.workItemId,
          );
        } else {
          const label = event.type === "worker.failed" ? "failed" : "timed out";
          this.workerOutcomes.set(event.workItemId, {
            summary: "",
            errors: [],
            failure: { kind: event.failure.kind, message: event.failure.message },
            atMs,
          });
          this.pushEvent(
            event,
            "worker",
            "err",
            `${id} ${label} · ${event.failure.kind}: ${oneLine(event.failure.message, 80)}`,
            event.workItemId,
          );
        }
        break;
      }
      case "session.created": {
        this.selectedSessionId ??= event.sessionId;
        this.pushEvent(event, "session", "neutral", "session created");
        break;
      }
      case "session.closed": {
        this.status = "closed";
        this.pushEvent(
          event,
          "session",
          "warn",
          `session closed${event.reason !== undefined ? ` · ${event.reason}` : ""}`,
        );
        break;
      }
    }
  }

  /** Structured Worker rows for the panel, in dispatch order. */
  workerRows(nowMs: number): WorkerRow[] {
    const rows: WorkerRow[] = [];
    for (const worker of this.workers.values()) {
      const frozen =
        worker.state === "done" ||
        worker.state === "failed" ||
        worker.state === "timed_out";
      rows.push({
        workItemId: worker.workItemId,
        kindLabel: worker.harness ? `${worker.kind}/${worker.harness}` : worker.kind,
        modelId: worker.modelId,
        state: worker.state,
        elapsed: formatElapsed(
          (frozen ? worker.lastMs : nowMs) - worker.originMs,
        ),
      });
    }
    return rows;
  }

  workerLines(nowMs: number): string[] {
    return this.workerRows(nowMs).map(
      (row) =>
        `* ${row.workItemId.slice(0, 8)} ${row.kindLabel} ${row.modelId ?? "-"} ${row.state} ${row.elapsed}`,
    );
  }

  transcriptLines(): string[] {
    return this.transcript.map((line) =>
      line.kind === "user"
        ? `> ${line.text}`
        : line.kind === "system"
          ? `# ${line.text}`
          : line.text,
    );
  }
}
