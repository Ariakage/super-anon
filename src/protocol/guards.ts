import type { ProtocolEvent } from "./events.ts";

/**
 * Structural validation for protocol events. Events cross trust boundaries
 * (for example, the WebSocket event stream), so `isProtocolEvent` checks the
 * envelope and shallow per-type required fields explicitly, without type
 * assertions. Unknown extra fields are tolerated for forward compatibility.
 */

const EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.created",
  "session.closed",
  "router.decision",
  "model.selection",
  "worker.queued",
  "worker.started",
  "worker.output",
  "worker.completed",
  "worker.failed",
  "worker.timed_out",
  "assistant.delta",
  "assistant.completed",
]);

const WORKER_FAILURE_KINDS: ReadonlySet<string> = new Set([
  "error",
  "timeout",
  "turn_limit",
  "abnormal_exit",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isOptionalString(record: Record<string, unknown>, key: string): boolean {
  const value: unknown = record[key];
  return value === undefined || typeof value === "string";
}

function isTimestampString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function isArrayOf(value: unknown, check: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every((item: unknown) => check(item));
}

function isWorkerRef(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  const kind: unknown = value["kind"];
  return (kind === "native" || kind === "acp") && isOptionalString(value, "harness");
}

function isWorkerArtifact(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  return isString(value["uri"]) && isOptionalString(value, "title");
}

function isWorkerReport(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isString(value["summary"]) &&
    isArrayOf(value["artifacts"], isWorkerArtifact) &&
    isStringArray(value["errors"])
  );
}

function isWorkerFailure(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  const kind: unknown = value["kind"];
  return (
    typeof kind === "string" &&
    WORKER_FAILURE_KINDS.has(kind) &&
    isString(value["message"]) &&
    isOptionalString(value, "partialOutput")
  );
}

function isRouterSubtask(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isNonEmptyString(value["id"]) &&
    isString(value["title"]) &&
    isOptionalString(value, "workItemId")
  );
}

function isRouterDecision(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  return isString(value["summary"]) && isArrayOf(value["subtasks"], isRouterSubtask);
}

function isModelRankingEntry(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  const score: unknown = value["score"];
  return (
    isString(value["modelId"]) &&
    isFiniteNumber(value["rank"]) &&
    (score === undefined || isFiniteNumber(score))
  );
}

function isModelSelection(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }
  return (
    isString(value["taskType"]) &&
    isOptionalString(value, "workItemId") &&
    isArrayOf(value["ranking"], isModelRankingEntry) &&
    isOptionalString(value, "pick") &&
    isStringArray(value["reasons"])
  );
}

function hasValidEnvelope(record: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(record["eventId"]) &&
    isNonEmptyString(record["sessionId"]) &&
    isNonNegativeInteger(record["sequence"]) &&
    isTimestampString(record["timestamp"])
  );
}

function hasValidWorkerFields(record: Record<string, unknown>): boolean {
  return isNonEmptyString(record["workItemId"]);
}

/**
 * Returns true when `value` structurally satisfies a {@link ProtocolEvent}:
 * a plain object with a valid envelope, a known `type` tag, and the
 * required fields for that type. Nested payloads (decision, selection,
 * worker ref, report, failure) are checked shallowly but completely with
 * respect to their required fields.
 */
export function isProtocolEvent(value: unknown): value is ProtocolEvent {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (!hasValidEnvelope(value)) {
    return false;
  }
  const type: unknown = value["type"];
  if (typeof type !== "string" || !EVENT_TYPES.has(type)) {
    return false;
  }

  switch (type) {
    case "session.created":
      return isOptionalString(value, "title");
    case "session.closed":
      return isOptionalString(value, "reason");
    case "router.decision":
      return isRouterDecision(value["decision"]);
    case "model.selection":
      return isModelSelection(value["selection"]);
    case "worker.queued":
      return (
        hasValidWorkerFields(value) &&
        isWorkerRef(value["worker"]) &&
        isOptionalString(value, "modelId")
      );
    case "worker.started":
      return (
        hasValidWorkerFields(value) &&
        isWorkerRef(value["worker"]) &&
        isOptionalString(value, "modelId") &&
        isNonEmptyString(value["startedAt"])
      );
    case "worker.output":
      return hasValidWorkerFields(value) && isString(value["text"]);
    case "worker.completed":
      return hasValidWorkerFields(value) && isWorkerReport(value["report"]);
    case "worker.failed":
    case "worker.timed_out":
      return hasValidWorkerFields(value) && isWorkerFailure(value["failure"]);
    case "assistant.delta":
      return isString(value["text"]);
    case "assistant.completed":
      return isString(value["text"]) && isOptionalString(value, "finishReason");
    default:
      return false;
  }
}
