import type { ProtocolEvent, Session } from "../protocol/index.ts";

/**
 * DOM-free view model for the WebUI (V1-18): session list, transcript,
 * and the live Worker panel. `src/web/main.ts` wires this to the DOM;
 * keeping the state logic here makes it testable without a browser.
 */
export interface TranscriptLine {
  kind: "user" | "assistant" | "system";
  text: string;
}

export interface WorkerView {
  workItemId: string;
  kind: string;
  harness?: string;
  modelId?: string;
  state: string;
  originMs: number;
  lastMs: number;
}

export function formatElapsed(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

function timestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export class WebUiState {
  sessions: Session[] = [];
  selectedSessionId: string | undefined;
  transcript: TranscriptLine[] = [];
  workers: Map<string, WorkerView> = new Map();
  workerOutputs: Map<string, string> = new Map();
  busy = false;
  status = "connecting";

  setSessions(sessions: readonly Session[]): void {
    this.sessions = [...sessions];
  }

  selectSession(sessionId: string): void {
    this.selectedSessionId = sessionId;
    this.transcript = [];
    this.workers.clear();
    this.workerOutputs.clear();
    this.busy = false;
  }

  setStatus(status: string): void {
    this.status = status;
  }

  noteUserText(text: string): void {
    this.transcript.push({ kind: "user", text });
    this.busy = true;
  }

  addSystemLine(text: string): void {
    this.transcript.push({ kind: "system", text });
  }

  endedWithoutCompletion(): void {
    this.busy = false;
    this.addSystemLine("[run ended without completion]");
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
        break;
      }
      case "assistant.completed": {
        this.busy = false;
        if (event.finishReason !== undefined && event.finishReason !== "stop") {
          this.addSystemLine(`(${event.finishReason})`);
        }
        break;
      }
      case "router.decision": {
        this.addSystemLine(`[router] ${event.decision.summary}`);
        break;
      }
      case "model.selection": {
        const reasons = event.selection.reasons.join("; ") || "no reasons";
        this.addSystemLine(
          `[model] ${event.selection.taskType} -> ${event.selection.pick ?? "-"} (${reasons})`,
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
        break;
      }
      case "session.created": {
        this.selectedSessionId ??= event.sessionId;
        break;
      }
      case "session.closed": {
        this.status = "closed";
        break;
      }
    }
  }

  workerLines(nowMs: number): string[] {
    const lines: string[] = [];
    for (const worker of this.workers.values()) {
      const frozen =
        worker.state === "done" ||
        worker.state === "failed" ||
        worker.state === "timed_out";
      const elapsed = formatElapsed(
        (frozen ? worker.lastMs : nowMs) - worker.originMs,
      );
      const kindLabel = worker.harness ? `${worker.kind}/${worker.harness}` : worker.kind;
      lines.push(
        `* ${worker.workItemId.slice(0, 8)} ${kindLabel} ${worker.modelId ?? "-"} ${worker.state} ${elapsed}`,
      );
    }
    return lines;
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
