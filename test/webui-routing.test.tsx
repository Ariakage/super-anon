/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type {
  AnonSettings,
  ModelEntry,
  ProtocolEvent,
} from "../src/protocol/index.ts";
import { WebUiState } from "../src/web/view.ts";
import {
  HORIZONTAL_MIN_WIDTH,
  NODE_ROUTER,
  NODE_SELECTOR,
  NODE_YOU,
  UNKNOWN_MODEL_ID,
  buildRoutingModel,
  layoutGraph,
  modelKey,
  workerKey,
  type Box,
  type GraphLayout,
} from "../src/web/routing-model.ts";
import { RoutingGraph, StreamFeed } from "../src/web/routing-graph.tsx";

const BASE = Date.parse("2026-12-11T00:00:00.000Z");
/** 100 ms after the last event of the scenario: everything is still fresh. */
const LIVE = BASE + 1000;

let sequence = 0;

/** A protocol event 100 ms after the previous one, from a known base. */
function event(
  fields: Partial<ProtocolEvent> & { type: ProtocolEvent["type"] },
): ProtocolEvent {
  sequence += 1;
  return {
    eventId: "e-" + sequence,
    sessionId: "s-1",
    sequence,
    timestamp: new Date(BASE + sequence * 100).toISOString(),
    ...fields,
  } as ProtocolEvent;
}

/** A run in flight: one native Worker streaming, one ACP Worker failed,
 *  the Router streaming its answer. */
function scenario(): WebUiState {
  sequence = 0;
  const state = new WebUiState();
  state.selectSession("s-1");
  state.setStatus("live");
  state.noteUserText("compare two approaches");
  state.applyEvent(
    event({
      type: "router.decision",
      decision: {
        summary: "Dispatching two subtasks",
        subtasks: [
          { id: "t1", title: "read the docs", workItemId: "w-aaaaaaaa" },
          { id: "t2", title: "check the tests", workItemId: "w-bbbbbbbb" },
        ],
      },
    }),
  );
  state.applyEvent(
    event({
      type: "model.selection",
      selection: {
        taskType: "coding",
        workItemId: "w-aaaaaaaa",
        ranking: [
          { modelId: "m-fast", rank: 1, score: 0.912 },
          { modelId: "m-deep", rank: 2, score: 0.774 },
          { modelId: "m-router", rank: 3, score: 0.55 },
        ],
        pick: "m-fast",
        reasons: ["top score", "within the latency budget"],
      },
    }),
  );
  state.applyEvent(
    event({
      type: "worker.queued",
      workItemId: "w-aaaaaaaa",
      worker: { kind: "native" },
      modelId: "m-fast",
    }),
  );
  state.applyEvent(
    event({
      type: "worker.started",
      workItemId: "w-aaaaaaaa",
      worker: { kind: "native" },
      modelId: "m-fast",
      startedAt: new Date(BASE + 400).toISOString(),
    }),
  );
  state.applyEvent(
    event({
      type: "worker.output",
      workItemId: "w-aaaaaaaa",
      text: "reading the design notes",
    }),
  );
  state.applyEvent(
    event({
      type: "worker.queued",
      workItemId: "w-bbbbbbbb",
      worker: { kind: "acp", harness: "codex" },
      modelId: "m-deep",
    }),
  );
  state.applyEvent(
    event({
      type: "worker.started",
      workItemId: "w-bbbbbbbb",
      worker: { kind: "acp", harness: "codex" },
      modelId: "m-deep",
      startedAt: new Date(BASE + 700).toISOString(),
    }),
  );
  state.applyEvent(
    event({
      type: "worker.failed",
      workItemId: "w-bbbbbbbb",
      failure: { kind: "abnormal_exit", message: "process exited with code 1" },
    }),
  );
  state.applyEvent(event({ type: "assistant.delta", text: "Here is the comparison" }));
  return state;
}

const settings: AnonSettings = {
  routerModel: "m-router",
  defaultEffort: "high",
  modelEfforts: { "m-fast": "low" },
};
const models: ModelEntry[] = [
  {
    id: "m-fast",
    tags: ["fast"],
    benchmarks: { coding: 88.4 },
    cost: { inputUsdPerMillionTokens: 1.25, outputUsdPerMillionTokens: 10 },
    latency: { timeToFirstTokenMs: 420, outputTokensPerSecond: 96 },
  },
  { id: "m-deep", tags: ["coding", "long-context"] },
  { id: "m-router" },
  { id: "m-offline" },
];
const reachable = ["m-fast", "m-deep", "m-router"];

function modelFor(state: WebUiState, nowMs: number) {
  return buildRoutingModel({
    state,
    settings,
    models,
    reachableModelIds: reachable,
    nowMs,
  });
}

function boxOf(layout: GraphLayout, key: string): Box {
  const box = layout.boxes[key];
  if (box === undefined) {
    throw new Error("no box for " + key);
  }
  return box;
}

/** Every node inside the canvas, none overlapping, every edge attached. */
function expectSoundLayout(layout: GraphLayout): void {
  const boxes: Box[] = layout.order.map((key) => boxOf(layout, key));
  for (const box of boxes) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.w).toBeLessThanOrEqual(layout.width);
    expect(box.y + box.h).toBeLessThanOrEqual(layout.height);
  }
  for (const [i, a] of boxes.entries()) {
    for (const [j, b] of boxes.entries()) {
      if (i < j) {
        const overlap =
          a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(overlap).toBe(false);
      }
    }
  }
  for (const edge of layout.edges) {
    expect(edge.path.startsWith("M ")).toBe(true);
    expect(edge.length).toBeGreaterThan(0);
    boxOf(layout, edge.from);
    boxOf(layout, edge.to);
  }
}

describe("WebUiState routing stream", () => {
  test("records routing events in order and resets with the session", () => {
    const state = scenario();
    expect(state.feed.map((entry) => entry.kind)).toEqual([
      "you",
      "router",
      "select",
      "worker",
      "worker",
      "worker",
      "worker",
      "worker",
    ]);
    expect(state.feed[2]?.text).toContain("coding → m-fast (#1 · 0.912)");
    const failed = state.feed[state.feed.length - 1];
    expect(failed?.tone).toBe("err");
    expect(failed?.text).toContain("abnormal_exit");
    expect(state.decisions).toHaveLength(1);
    expect(state.decisions[0]?.subtasks).toHaveLength(2);
    expect(state.answerTail).toBe("Here is the comparison");
    expect(state.workerOutcomes.get("w-bbbbbbbb")?.failure?.kind).toBe("abnormal_exit");

    state.selectSession("s-2");
    expect(state.feed).toEqual([]);
    expect(state.decisions).toEqual([]);
    expect(state.workerOutcomes.size).toBe(0);
    expect(state.answerTail).toBe("");
  });

  test("notes the user's message and a run that ends without completion", () => {
    const state = new WebUiState();
    state.selectSession("s-1");
    state.noteUserText("hi");
    state.endedWithoutCompletion();
    expect(state.feed.map((entry) => entry.kind)).toEqual(["you", "answer"]);
    expect(state.feed[1]?.tone).toBe("warn");
  });

  test("keeps the stream bounded", () => {
    sequence = 0;
    const state = new WebUiState();
    state.selectSession("s-1");
    for (let i = 0; i < 120; i += 1) {
      state.applyEvent(event({ type: "session.created" }));
    }
    expect(state.feed).toHaveLength(80);
    expect(state.feed[0]?.sequence).toBe(41);
  });
});

describe("buildRoutingModel", () => {
  test("shows each model's status and groups Workers under their model", () => {
    const model = modelFor(scenario(), LIVE);
    expect(model.router.modelId).toBe("m-router");
    expect(model.router.effort).toBe("high");
    expect(model.router.phase).toBe("answering");
    expect(model.router.streaming).toBe(true);
    expect(model.router.tail).toContain("Here is the comparison");
    expect(model.selector.taskType).toBe("coding");
    expect(model.selector.pick).toBe("m-fast");
    expect(model.selector.candidates).toBe(3);
    expect(model.selector.fresh).toBe(true);
    expect(model.models.map((entry) => entry.id)).toEqual([
      "m-fast",
      "m-deep",
      "m-router",
      "m-offline",
    ]);

    const fast = model.models[0];
    expect(fast?.status).toBe("running");
    expect(fast?.picked).toBe(true);
    expect(fast?.rank).toBe(1);
    expect(fast?.score).toBe(0.912);
    expect(fast?.scoreRatio).toBe(1);
    expect(fast?.reachable).toBe(true);
    expect(fast?.meta).toContain("effort low");
    expect(fast?.meta).toContain("coding 88.4");
    expect(fast?.workers).toHaveLength(1);
    expect(fast?.workers[0]?.state).toBe("running");
    expect(fast?.workers[0]?.streaming).toBe(true);
    expect(fast?.workers[0]?.tail).toContain("reading the design notes");

    const deep = model.models[1];
    expect(deep?.status).toBe("idle");
    expect(deep?.failed).toBe(1);
    expect(deep?.workers[0]?.kindLabel).toBe("acp/codex");
    expect(deep?.workers[0]?.state).toBe("failed");
    expect(deep?.workers[0]?.tail).toContain("abnormal_exit");

    expect(model.models[2]?.isRouter).toBe(true);
    expect(model.models[3]?.reachable).toBe(false);
    expect(model.models[3]?.status).toBe("offline");
    expect(model.totals).toEqual({ running: 1, queued: 0, done: 0, failed: 1 });
    expect(model.hiddenModels).toBe(0);
  });

  test("falls back to the last decision once the answer stops streaming", () => {
    const state = scenario();
    const later = modelFor(state, BASE + 20_000);
    expect(later.router.phase).toBe("dispatching");
    expect(later.router.streaming).toBe(false);
    expect(later.router.tail).toBe("Dispatching two subtasks");
    expect(later.selector.fresh).toBe(false);
    expect(later.models[0]?.workers[0]?.streaming).toBe(false);
    state.busy = false;
    expect(modelFor(state, BASE + 20_000).router.phase).toBe("idle");
  });

  test("buckets Workers without a model and caps long lists", () => {
    sequence = 0;
    const state = new WebUiState();
    state.selectSession("s-1");
    for (let i = 1; i <= 8; i += 1) {
      state.applyEvent(
        event({
          type: "worker.queued",
          workItemId: "w-" + i,
          worker: { kind: "native" },
          modelId: "m-1",
        }),
      );
    }
    state.applyEvent(
      event({ type: "worker.queued", workItemId: "w-none", worker: { kind: "native" } }),
    );
    const registry: ModelEntry[] = [];
    const reachableIds: string[] = [];
    for (let i = 1; i <= 8; i += 1) {
      registry.push({ id: "m-" + i });
      reachableIds.push("m-" + i);
    }
    const model = buildRoutingModel({
      state,
      settings: undefined,
      models: registry,
      reachableModelIds: reachableIds,
      nowMs: LIVE,
    });
    expect(model.models).toHaveLength(6);
    expect(model.models[0]?.id).toBe("m-1");
    expect(model.models[0]?.workers.map((worker) => worker.workItemId)).toEqual([
      "w-3",
      "w-4",
      "w-5",
      "w-6",
      "w-7",
      "w-8",
    ]);
    expect(model.models[0]?.hiddenWorkers).toBe(2);
    expect(model.hiddenModels).toBe(3);
    const bucket = model.models[model.models.length - 1];
    expect(bucket?.id).toBe(UNKNOWN_MODEL_ID);
    expect(bucket?.synthetic).toBe(true);
    expect(bucket?.workers.map((worker) => worker.workItemId)).toEqual(["w-none"]);
  });
});

describe("layoutGraph", () => {
  test("draws a left-to-right diagram in wide containers", () => {
    const layout = layoutGraph(modelFor(scenario(), LIVE), 1000);
    expect(layout.orientation).toBe("horizontal");
    expectSoundLayout(layout);
    const you = boxOf(layout, NODE_YOU);
    const router = boxOf(layout, NODE_ROUTER);
    const selector = boxOf(layout, NODE_SELECTOR);
    expect(you.x + you.w).toBeLessThanOrEqual(router.x);
    expect(router.x + router.w).toBeLessThanOrEqual(selector.x);
    const center = (box: Box): number => box.y + box.h / 2;
    expect(Math.abs(center(you) - center(router))).toBeLessThanOrEqual(1);
    expect(Math.abs(center(router) - center(selector))).toBeLessThanOrEqual(1);
    const fast = boxOf(layout, modelKey("m-fast"));
    const worker = boxOf(layout, workerKey("w-aaaaaaaa"));
    expect(fast.x + fast.w).toBeLessThanOrEqual(worker.x);
    expect(worker.y).toBeGreaterThanOrEqual(fast.y);

    expect(layout.edges).toHaveLength(8);
    const tone = (from: string, to: string): string | undefined =>
      layout.edges.find((edge) => edge.from === from && edge.to === to)?.tone;
    expect(tone(NODE_YOU, NODE_ROUTER)).toBe("active");
    expect(tone(NODE_ROUTER, NODE_SELECTOR)).toBe("active");
    expect(tone(NODE_SELECTOR, modelKey("m-fast"))).toBe("active");
    expect(tone(NODE_SELECTOR, modelKey("m-deep"))).toBe("idle");
    expect(tone(modelKey("m-fast"), workerKey("w-aaaaaaaa"))).toBe("active");
    expect(tone(modelKey("m-deep"), workerKey("w-bbbbbbbb"))).toBe("err");
    expect(
      layout.edges.filter((edge) => edge.packets > 0).map((edge) => edge.to),
    ).toEqual([NODE_ROUTER, NODE_SELECTOR, modelKey("m-fast"), workerKey("w-aaaaaaaa")]);
    expect(layout.labels.map((label) => label.text)).toEqual([
      "message",
      "rank",
    ]);
  });

  test("draws an indented tree in narrow containers", () => {
    const layout = layoutGraph(modelFor(scenario(), LIVE), 480);
    expect(layout.orientation).toBe("tree");
    expectSoundLayout(layout);
    expect(boxOf(layout, NODE_ROUTER).x).toBeGreaterThan(boxOf(layout, NODE_YOU).x);
    expect(boxOf(layout, modelKey("m-fast")).x).toBeGreaterThan(
      boxOf(layout, NODE_SELECTOR).x,
    );
    expect(boxOf(layout, workerKey("w-aaaaaaaa")).x).toBeGreaterThan(
      boxOf(layout, modelKey("m-fast")).x,
    );
    let previous = -1;
    for (const key of layout.order) {
      const box = boxOf(layout, key);
      expect(box.y).toBeGreaterThan(previous);
      previous = box.y;
    }
    expect(layout.edges).toHaveLength(8);
  });

  test("switches layout at the documented width", () => {
    const model = modelFor(scenario(), LIVE);
    const wide = layoutGraph(model, HORIZONTAL_MIN_WIDTH);
    expect(wide.orientation).toBe("horizontal");
    expectSoundLayout(wide);
    expect(layoutGraph(model, HORIZONTAL_MIN_WIDTH - 1).orientation).toBe("tree");
  });

  test("keeps the pipeline shape with no models and no Workers", () => {
    const state = new WebUiState();
    state.selectSession("s-1");
    const model = buildRoutingModel({
      state,
      settings: undefined,
      models: [],
      reachableModelIds: [],
      nowMs: LIVE,
    });
    const layout = layoutGraph(model, 1000);
    expect(layout.order).toEqual([
      NODE_YOU,
      NODE_ROUTER,
      NODE_SELECTOR,
      "empty:models",
      "empty:workers",
    ]);
    expectSoundLayout(layout);
  });
});

describe("Routing page components", () => {
  const props = {
    state: scenario(),
    settings,
    models,
    reachableModelIds: reachable,
    harnessNames: ["codex"],
  };

  test("the graph renders model status, streaming edges and Worker tails", () => {
    const html = renderToString(<RoutingGraph {...props} nowMs={LIVE} width={1000} />);
    expect(html).toContain('data-orientation="horizontal"');
    expect(html).toContain('aria-label="Live routing graph"');
    expect(html).toContain("Router");
    expect(html).toContain("Model selector");
    expect(html).toContain("m-fast");
    expect(html).toContain("running ×1");
    expect(html).toContain("online");
    expect(html).toContain("acp/codex");
    expect(html).toContain("reading the design notes");
    expect(html).toContain("Here is the comparison");
    expect(html).toContain('class="redge-flow"');
    expect(html).toContain("animateMotion");
  });

  test("the graph falls back to the tree layout when narrow", () => {
    const html = renderToString(<RoutingGraph {...props} nowMs={LIVE} width={480} />);
    expect(html).toContain('data-orientation="tree"');
    expect(html).toContain("m-deep");
  });

  test("the stream lists events newest first", () => {
    const html = renderToString(
      <StreamFeed entries={props.state.feed} live={props.state.busy} nowMs={LIVE} />,
    );
    expect(html).toContain("Live stream");
    expect(html).toContain("coding → m-fast");
    expect(html).toContain("streaming");
    expect(html).toContain("8 events");
    const empty = renderToString(<StreamFeed entries={[]} live={false} nowMs={LIVE} />);
    expect(empty).toContain("No events yet");
  });
});
