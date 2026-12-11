import { describe, expect, test } from "bun:test";
import { isProtocolEvent } from "../src/protocol/index.ts";
import type {
  CancelSessionResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  GetSessionStateResponse,
  ListSessionsResponse,
  ProtocolError,
  ProtocolEvent,
  SendMessageRequest,
  SendMessageResponse,
  Session,
} from "../src/protocol/index.ts";

const timestamp = "2026-12-11T00:00:00.000Z";

const validEvents: readonly ProtocolEvent[] = [
  {
    eventId: "evt-1",
    sessionId: "ses-1",
    sequence: 0,
    timestamp,
    type: "session.created",
    title: "Investigation",
  },
  {
    eventId: "evt-2",
    sessionId: "ses-1",
    sequence: 1,
    timestamp,
    type: "session.closed",
    reason: "done",
  },
  {
    eventId: "evt-3",
    sessionId: "ses-1",
    sequence: 2,
    timestamp,
    type: "router.decision",
    decision: {
      summary: "Split the task in two",
      subtasks: [
        { id: "sub-1", title: "Research", workItemId: "work-1" },
        { id: "sub-2", title: "Draft" },
      ],
    },
  },
  {
    eventId: "evt-4",
    sessionId: "ses-1",
    sequence: 3,
    timestamp,
    type: "model.selection",
    selection: {
      taskType: "research",
      workItemId: "work-1",
      ranking: [
        { modelId: "model-a", rank: 1, score: 0.9 },
        { modelId: "model-b", rank: 2 },
      ],
      pick: "model-a",
      reasons: ["highest score"],
    },
  },
  {
    eventId: "evt-5",
    sessionId: "ses-1",
    sequence: 4,
    timestamp,
    type: "worker.queued",
    workItemId: "work-1",
    worker: { kind: "native" },
    modelId: "model-a",
  },
  {
    eventId: "evt-6",
    sessionId: "ses-1",
    sequence: 5,
    timestamp,
    type: "worker.started",
    workItemId: "work-2",
    worker: { kind: "acp", harness: "codex-acp" },
    startedAt: timestamp,
  },
  {
    eventId: "evt-7",
    sessionId: "ses-1",
    sequence: 6,
    timestamp,
    type: "worker.output",
    workItemId: "work-1",
    text: "partial output",
  },
  {
    eventId: "evt-8",
    sessionId: "ses-1",
    sequence: 7,
    timestamp,
    type: "worker.completed",
    workItemId: "work-1",
    report: {
      summary: "Finished",
      artifacts: [{ uri: "file:///tmp/report.md", title: "Report" }],
      errors: [],
    },
  },
  {
    eventId: "evt-9",
    sessionId: "ses-1",
    sequence: 8,
    timestamp,
    type: "worker.failed",
    workItemId: "work-2",
    failure: { kind: "error", message: "boom", partialOutput: "so far" },
  },
  {
    eventId: "evt-10",
    sessionId: "ses-1",
    sequence: 9,
    timestamp,
    type: "worker.timed_out",
    workItemId: "work-3",
    failure: { kind: "timeout", message: "deadline exceeded" },
  },
  {
    eventId: "evt-11",
    sessionId: "ses-1",
    sequence: 10,
    timestamp,
    type: "assistant.delta",
    text: "Hello",
  },
  {
    eventId: "evt-12",
    sessionId: "ses-1",
    sequence: 11,
    timestamp,
    type: "assistant.completed",
    text: "Hello, world",
    finishReason: "stop",
  },
];

describe("isProtocolEvent", () => {
  for (const event of validEvents) {
    test(`accepts ${event.type}`, () => {
      expect(isProtocolEvent(event)).toBe(true);
    });
  }

  const invalidCases: readonly (readonly [string, unknown])[] = [
    [
      "missing sessionId",
      {
        eventId: "evt-x",
        sequence: 0,
        timestamp,
        type: "assistant.delta",
        text: "hi",
      },
    ],
    [
      "empty eventId",
      {
        eventId: "",
        sessionId: "ses-1",
        sequence: 0,
        timestamp,
        type: "assistant.delta",
        text: "hi",
      },
    ],
    [
      "negative sequence",
      {
        eventId: "evt-x",
        sessionId: "ses-1",
        sequence: -1,
        timestamp,
        type: "assistant.delta",
        text: "hi",
      },
    ],
    [
      "non-integer sequence",
      {
        eventId: "evt-x",
        sessionId: "ses-1",
        sequence: 1.5,
        timestamp,
        type: "assistant.delta",
        text: "hi",
      },
    ],
    [
      "unknown type tag",
      {
        eventId: "evt-x",
        sessionId: "ses-1",
        sequence: 0,
        timestamp,
        type: "session.exploded",
      },
    ],
    [
      "bad timestamp",
      {
        eventId: "evt-x",
        sessionId: "ses-1",
        sequence: 0,
        timestamp: "not-a-date",
        type: "assistant.delta",
        text: "hi",
      },
    ],
    [
      "worker.failed with invalid failure.kind",
      {
        eventId: "evt-x",
        sessionId: "ses-1",
        sequence: 0,
        timestamp,
        type: "worker.failed",
        workItemId: "work-1",
        failure: { kind: "exploded", message: "boom" },
      },
    ],
    [
      "worker event without workItemId",
      {
        eventId: "evt-x",
        sessionId: "ses-1",
        sequence: 0,
        timestamp,
        type: "worker.output",
        text: "hi",
      },
    ],
    [
      "router.decision with non-string summary",
      {
        eventId: "evt-x",
        sessionId: "ses-1",
        sequence: 0,
        timestamp,
        type: "router.decision",
        decision: { summary: 42, subtasks: [] },
      },
    ],
    ["null input", null],
    ["undefined input", undefined],
    ["number input", 42],
    ["string input", "session.created"],
    ["array input", []],
    ["boolean input", true],
  ];

  for (const [name, value] of invalidCases) {
    test(`rejects ${name}`, () => {
      expect(isProtocolEvent(value)).toBe(false);
    });
  }
});

describe("Session API types", () => {
  test("fixtures satisfy the exported shapes", () => {
    const session: Session = {
      id: "ses-1",
      title: "Investigation",
      status: "active",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const createRequest: CreateSessionRequest = { title: "Investigation" };
    const createResponse: CreateSessionResponse = { session };
    const listResponse: ListSessionsResponse = { sessions: [session] };
    const sendRequest: SendMessageRequest = { content: "hello" };
    const sendResponse: SendMessageResponse = { sessionId: session.id };
    const cancelResponse: CancelSessionResponse = {
      sessionId: session.id,
      cancelled: true,
    };
    const stateResponse: GetSessionStateResponse = {
      session,
      busy: false,
      activeWorkItemIds: [],
    };
    const error: ProtocolError = {
      error: { code: "not_found", message: "no such session" },
    };

    expect(createRequest.title).toBe("Investigation");
    expect(createResponse.session.id).toBe("ses-1");
    expect(listResponse.sessions).toHaveLength(1);
    expect(sendRequest.content).toBe("hello");
    expect(sendResponse.sessionId).toBe("ses-1");
    expect(cancelResponse.cancelled).toBe(true);
    expect(stateResponse.busy).toBe(false);
    expect(stateResponse.activeWorkItemIds).toEqual([]);
    expect(error.error.code).toBe("not_found");
  });
});
