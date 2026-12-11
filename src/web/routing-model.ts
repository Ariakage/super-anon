import type {
  AnonSettings,
  ModelEntry,
  ModelRankingEntry,
} from "../protocol/index.ts";
import {
  formatElapsed,
  oneLine,
  type WebUiState,
  type WorkerView,
} from "./view.ts";

/**
 * Routing graph model and layout, free of DOM and React so both can be
 * unit-tested. `buildRoutingModel` turns the live session state plus
 * the admin snapshot into the tree the Routing page draws (You →
 * Router → model selector → models → Workers); `layoutGraph` places
 * that tree either as a left-to-right node-link diagram or, in narrow
 * windows, as an indented tree.
 */

/** How long a model pick keeps the selector's edges streaming. */
export const SELECTION_FRESH_MS = 6000;
/** How long after its last delta the Router still counts as answering. */
export const ANSWER_FRESH_MS = 1500;
/** How long after its last output a running Worker still counts as streaming. */
export const OUTPUT_FRESH_MS = 1500;

/** Model bucket for Workers that reported no model. */
export const UNKNOWN_MODEL_ID = "(model not reported)";

const MAX_MODELS = 6;
const MAX_WORKERS_PER_MODEL = 6;
const TAIL_CHARS = 72;

export type ModelStatus = "running" | "queued" | "picked" | "offline" | "idle";
export type RouterPhase = "idle" | "thinking" | "dispatching" | "answering";

export interface WorkerNode {
  workItemId: string;
  shortId: string;
  kindLabel: string;
  modelId: string | undefined;
  state: string;
  elapsed: string;
  originMs: number;
  lastMs: number;
  /** Running and still producing output. */
  streaming: boolean;
  /** Output tail while running, report or failure afterwards. */
  tail: string;
}

export interface ModelNode {
  id: string;
  /** The bucket for Workers that reported no model. */
  synthetic: boolean;
  isRouter: boolean;
  /** `undefined` when the model is in neither the reachable list nor the registry. */
  reachable: boolean | undefined;
  meta: string;
  rank: number | undefined;
  score: number | undefined;
  /** Score relative to the best candidate of the latest ranking (0..1). */
  scoreRatio: number;
  /** Picked by the latest selection. */
  picked: boolean;
  pickedCount: number;
  running: number;
  queued: number;
  done: number;
  failed: number;
  status: ModelStatus;
  workers: WorkerNode[];
  hiddenWorkers: number;
}

export interface SourceNode {
  sessionId: string | undefined;
  active: boolean;
  status: string;
}

export interface RouterNode {
  modelId: string | undefined;
  effort: string | undefined;
  phase: RouterPhase;
  activeWorkers: number;
  streaming: boolean;
  tail: string;
}

export interface SelectorNode {
  taskType: string | undefined;
  pick: string | undefined;
  candidates: number;
  agoMs: number | undefined;
  fresh: boolean;
  reasons: string;
}

export interface WorkerTotals {
  running: number;
  queued: number;
  done: number;
  failed: number;
}

export interface RoutingModel {
  source: SourceNode;
  router: RouterNode;
  selector: SelectorNode;
  models: ModelNode[];
  hiddenModels: number;
  totals: WorkerTotals;
}

export interface RoutingInputs {
  state: WebUiState;
  settings: AnonSettings | undefined;
  models: readonly ModelEntry[];
  reachableModelIds: readonly string[];
  nowMs: number;
}

function tailText(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `…${flat.slice(-max)}` : flat;
}

function effortFor(
  settings: AnonSettings | undefined,
  entry: ModelEntry | undefined,
  id: string,
): string | undefined {
  return settings?.modelEfforts?.[id] ?? entry?.effort ?? settings?.defaultEffort;
}

function modelMeta(
  entry: ModelEntry | undefined,
  effort: string | undefined,
  counts: WorkerTotals,
): string {
  const parts: string[] = [];
  if (effort !== undefined) {
    parts.push(`effort ${effort}`);
  }
  if (entry !== undefined) {
    const tags = (entry.tags ?? []).slice(0, 3);
    if (tags.length > 0) {
      parts.push(tags.join(", "));
    }
    const benchmarks = Object.entries(entry.benchmarks ?? {})
      .slice(0, 2)
      .map(([name, score]) => `${name} ${score}`);
    if (benchmarks.length > 0) {
      parts.push(benchmarks.join(" · "));
    }
    if (entry.cost !== undefined) {
      const input = entry.cost.inputUsdPerMillionTokens ?? "—";
      const output = entry.cost.outputUsdPerMillionTokens ?? "—";
      parts.push(`$${input}/$${output} per Mtok`);
    }
    if (entry.latency?.timeToFirstTokenMs !== undefined) {
      parts.push(`ttft ${entry.latency.timeToFirstTokenMs}ms`);
    }
    if (entry.latency?.outputTokensPerSecond !== undefined) {
      parts.push(`${entry.latency.outputTokensPerSecond} tok/s`);
    }
  }
  if (parts.length === 0) {
    parts.push("not in the registry");
  }
  if (counts.done > 0) {
    parts.push(`done ×${counts.done}`);
  }
  if (counts.failed > 0) {
    parts.push(`failed ×${counts.failed}`);
  }
  return parts.join(" · ");
}

function countInto(totals: WorkerTotals, state: string): void {
  if (state === "running") {
    totals.running += 1;
  } else if (state === "queued") {
    totals.queued += 1;
  } else if (state === "done") {
    totals.done += 1;
  } else if (state === "failed" || state === "timed_out") {
    totals.failed += 1;
  }
}

function workerNode(state: WebUiState, worker: WorkerView, nowMs: number): WorkerNode {
  const frozen =
    worker.state === "done" || worker.state === "failed" || worker.state === "timed_out";
  const streaming = worker.state === "running" && nowMs - worker.lastMs < OUTPUT_FRESH_MS;
  const outcome = state.workerOutcomes.get(worker.workItemId);
  let tail = "";
  if (worker.state === "running") {
    const output = state.workerOutputs.get(worker.workItemId) ?? "";
    tail = tailText(output.slice(-TAIL_CHARS * 2), TAIL_CHARS);
  } else if (outcome !== undefined) {
    tail =
      outcome.failure !== undefined
        ? `${outcome.failure.kind}: ${oneLine(outcome.failure.message, TAIL_CHARS)}`
        : oneLine(outcome.summary, TAIL_CHARS);
  }
  return {
    workItemId: worker.workItemId,
    shortId: worker.workItemId.slice(0, 8),
    kindLabel:
      worker.harness !== undefined ? `${worker.kind}/${worker.harness}` : worker.kind,
    modelId: worker.modelId,
    state: worker.state,
    elapsed: formatElapsed((frozen ? worker.lastMs : nowMs) - worker.originMs),
    originMs: worker.originMs,
    lastMs: worker.lastMs,
    streaming,
    tail,
  };
}

/** The most recent `keep` Workers, in dispatch order. */
function recentWorkers(workers: readonly WorkerNode[], keep: number): WorkerNode[] {
  return [...workers]
    .sort((a, b) => b.originMs - a.originMs)
    .slice(0, keep)
    .sort((a, b) => a.originMs - b.originMs);
}

export function buildRoutingModel(input: RoutingInputs): RoutingModel {
  const { state, nowMs } = input;
  const settings = input.settings;
  const latest = state.selections[state.selections.length - 1];
  const ranked = new Map<string, ModelRankingEntry>();
  for (const entry of latest?.ranking ?? []) {
    if (!ranked.has(entry.modelId)) {
      ranked.set(entry.modelId, entry);
    }
  }
  const maxScore = Math.max(
    0.0001,
    ...[...ranked.values()].map((entry) => entry.score ?? 0),
  );
  const pickedCount = new Map<string, number>();
  for (const selection of state.selections) {
    if (selection.pick !== undefined) {
      pickedCount.set(selection.pick, (pickedCount.get(selection.pick) ?? 0) + 1);
    }
  }

  const byModel = new Map<string, WorkerNode[]>();
  const totals: WorkerTotals = { running: 0, queued: 0, done: 0, failed: 0 };
  let activeWorkers = 0;
  for (const worker of state.workers.values()) {
    const key = worker.modelId ?? UNKNOWN_MODEL_ID;
    const node = workerNode(state, worker, nowMs);
    const list = byModel.get(key);
    if (list === undefined) {
      byModel.set(key, [node]);
    } else {
      list.push(node);
    }
    countInto(totals, worker.state);
    if (worker.state === "running" || worker.state === "queued") {
      activeWorkers += 1;
    }
  }

  const registry = new Map(input.models.map((entry) => [entry.id, entry]));
  const reachable = new Set(input.reachableModelIds);
  const ids = new Set<string>([
    ...registry.keys(),
    ...reachable,
    ...ranked.keys(),
    ...byModel.keys(),
  ]);
  const models: ModelNode[] = [...ids].map((id) => {
    const entry = registry.get(id);
    const workers = byModel.get(id) ?? [];
    const counts: WorkerTotals = { running: 0, queued: 0, done: 0, failed: 0 };
    for (const worker of workers) {
      countInto(counts, worker.state);
    }
    const rankedEntry = ranked.get(id);
    const synthetic = id === UNKNOWN_MODEL_ID;
    const isReachable = synthetic
      ? undefined
      : reachable.has(id)
        ? true
        : entry !== undefined
          ? false
          : undefined;
    const score = rankedEntry?.score;
    const visible =
      workers.length > MAX_WORKERS_PER_MODEL
        ? recentWorkers(workers, MAX_WORKERS_PER_MODEL)
        : workers;
    const picked = latest?.pick === id;
    const status: ModelStatus =
      counts.running > 0
        ? "running"
        : counts.queued > 0
          ? "queued"
          : picked
            ? "picked"
            : isReachable === false
              ? "offline"
              : "idle";
    return {
      id,
      synthetic,
      isRouter: settings?.routerModel === id,
      reachable: isReachable,
      meta: synthetic
        ? "the Worker reported no model"
        : modelMeta(entry, effortFor(settings, entry, id), counts),
      rank: rankedEntry?.rank,
      score,
      scoreRatio:
        score !== undefined ? Math.min(1, Math.max(0, score / maxScore)) : 0,
      picked,
      pickedCount: pickedCount.get(id) ?? 0,
      running: counts.running,
      queued: counts.queued,
      done: counts.done,
      failed: counts.failed,
      status,
      workers: visible,
      hiddenWorkers: workers.length - visible.length,
    };
  });

  // Ranked candidates first, then models in use, the Router's own
  // model, reachable models, and the rest; the unknown-model bucket last.
  models.sort((a, b) => {
    if (a.synthetic !== b.synthetic) {
      return a.synthetic ? 1 : -1;
    }
    const rankA = a.rank ?? Number.MAX_SAFE_INTEGER;
    const rankB = b.rank ?? Number.MAX_SAFE_INTEGER;
    if (rankA !== rankB) {
      return rankA - rankB;
    }
    const activeA = a.running + a.queued > 0 ? 0 : 1;
    const activeB = b.running + b.queued > 0 ? 0 : 1;
    if (activeA !== activeB) {
      return activeA - activeB;
    }
    if (a.isRouter !== b.isRouter) {
      return a.isRouter ? -1 : 1;
    }
    const reachA = a.reachable === true ? 0 : 1;
    const reachB = b.reachable === true ? 0 : 1;
    if (reachA !== reachB) {
      return reachA - reachB;
    }
    return a.id.localeCompare(b.id);
  });

  // Cap the column; a model with Workers is always shown.
  const visible: ModelNode[] = [];
  let hiddenModels = 0;
  for (const model of models) {
    const inUse = model.workers.length > 0;
    if (visible.length < MAX_MODELS || inUse) {
      if (visible.length >= MAX_MODELS) {
        const drop = visible.findLastIndex((shown) => shown.workers.length === 0);
        if (drop >= 0) {
          visible.splice(drop, 1);
          hiddenModels += 1;
        }
      }
      visible.push(model);
    } else {
      hiddenModels += 1;
    }
  }

  const answering =
    state.busy && state.answerAtMs > 0 && nowMs - state.answerAtMs < ANSWER_FRESH_MS;
  const phase: RouterPhase = !state.busy
    ? "idle"
    : answering
      ? "answering"
      : activeWorkers > 0
        ? "dispatching"
        : "thinking";
  const decision = state.decisions[state.decisions.length - 1];
  const routerModel = settings?.routerModel;
  const router: RouterNode = {
    modelId: routerModel,
    effort:
      routerModel !== undefined
        ? effortFor(settings, registry.get(routerModel), routerModel)
        : undefined,
    phase,
    activeWorkers,
    streaming: answering,
    tail: answering
      ? tailText(state.answerTail, TAIL_CHARS)
      : decision !== undefined
        ? oneLine(decision.summary, TAIL_CHARS)
        : "",
  };
  const selector: SelectorNode = {
    taskType: latest?.taskType,
    pick: latest?.pick,
    candidates: latest?.ranking.length ?? 0,
    agoMs: latest !== undefined ? Math.max(0, nowMs - latest.atMs) : undefined,
    // Only while the run is in flight: a finished run streams nothing.
    fresh:
      state.busy && latest !== undefined && nowMs - latest.atMs < SELECTION_FRESH_MS,
    reasons: latest !== undefined ? latest.reasons.join("; ") : "",
  };
  return {
    source: {
      sessionId: state.selectedSessionId,
      active: state.busy,
      status: state.status,
    },
    router,
    selector,
    models: visible,
    hiddenModels,
    totals,
  };
}

/* Layout */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type EdgeTone = "idle" | "queued" | "pick" | "active" | "ok" | "err";

export interface EdgeView {
  id: string;
  from: string;
  to: string;
  tone: EdgeTone;
  path: string;
  arrow: string;
  length: number;
  /** Moving packets drawn on the edge (0 when it is not streaming). */
  packets: number;
}

export interface EdgeLabel {
  text: string;
  x: number;
  y: number;
  align: "center" | "start";
}

export interface GraphLayout {
  orientation: "horizontal" | "tree";
  width: number;
  height: number;
  boxes: Record<string, Box>;
  /** Node keys in paint order (pre-order). */
  order: string[];
  edges: EdgeView[];
  labels: EdgeLabel[];
}

export const NODE_YOU = "you";
export const NODE_ROUTER = "router";
export const NODE_SELECTOR = "selector";
export const MORE_MODELS = "more:models";
export const EMPTY_MODELS = "empty:models";
export const EMPTY_WORKERS = "empty:workers";

export const modelKey = (id: string): string => `model:${id}`;
export const workerKey = (id: string): string => `worker:${id}`;
export const moreWorkersKey = (modelId: string): string => `more:workers:${modelId}`;

type NodeKind = "you" | "router" | "selector" | "model" | "worker" | "more" | "empty";

interface LayoutNode {
  key: string;
  kind: NodeKind;
  depth: number;
  /** Tone of the edge from the parent to this node. */
  tone: EdgeTone;
  packets: number;
  label?: string;
  children: LayoutNode[];
}

const NODE_H: Record<NodeKind, number> = {
  you: 72,
  router: 104,
  selector: 88,
  model: 92,
  worker: 84,
  more: 30,
  empty: 56,
};
const MIN_W = { you: 88, router: 150, selector: 150, model: 200, workers: 176 };
const WEIGHT = { you: 0.11, router: 0.21, selector: 0.17, model: 0.26, workers: 0.25 };
const MIN_W_SUM = MIN_W.you + MIN_W.router + MIN_W.selector + MIN_W.model + MIN_W.workers;
const COLUMN_GAP = 44;
const ROW_GAP = 10;
const BLOCK_GAP = 14;
const TREE_GAP = 14;

/** Below this container width the graph is drawn as an indented tree. */
export const HORIZONTAL_MIN_WIDTH = MIN_W_SUM + 4 * COLUMN_GAP;

function n(value: number): number {
  return Math.round(value * 10) / 10;
}

function workerTone(state: string): EdgeTone {
  if (state === "running") {
    return "active";
  }
  if (state === "queued") {
    return "queued";
  }
  if (state === "done") {
    return "ok";
  }
  if (state === "failed" || state === "timed_out") {
    return "err";
  }
  return "idle";
}

interface LayoutTree {
  root: LayoutNode;
  selector: LayoutNode;
  hasWorkers: boolean;
}

function buildTree(model: RoutingModel): LayoutTree {
  const you: LayoutNode = {
    key: NODE_YOU,
    kind: "you",
    depth: 0,
    tone: "idle",
    packets: 0,
    children: [],
  };
  const router: LayoutNode = {
    key: NODE_ROUTER,
    kind: "router",
    depth: 1,
    tone: model.source.active ? "active" : "idle",
    packets: 2,
    label: "message",
    children: [],
  };
  const selector: LayoutNode = {
    key: NODE_SELECTOR,
    kind: "selector",
    depth: 2,
    tone:
      model.router.phase === "dispatching" || model.selector.fresh ? "active" : "idle",
    packets: 2,
    label: "rank",
    children: [],
  };
  you.children.push(router);
  router.children.push(selector);
  let hasWorkers = false;
  for (const entry of model.models) {
    const streaming = entry.picked && (model.selector.fresh || entry.running > 0);
    const node: LayoutNode = {
      key: modelKey(entry.id),
      kind: "model",
      depth: 3,
      tone: streaming ? "active" : entry.picked ? "pick" : "idle",
      packets: 2,
      children: [],
    };
    for (const worker of entry.workers) {
      hasWorkers = true;
      node.children.push({
        key: workerKey(worker.workItemId),
        kind: "worker",
        depth: 4,
        tone: workerTone(worker.state),
        packets: worker.state === "running" ? 2 : 0,
        children: [],
      });
    }
    if (entry.hiddenWorkers > 0) {
      hasWorkers = true;
      node.children.push({
        key: moreWorkersKey(entry.id),
        kind: "more",
        depth: 4,
        tone: "idle",
        packets: 0,
        children: [],
      });
    }
    selector.children.push(node);
  }
  if (model.hiddenModels > 0) {
    selector.children.push({
      key: MORE_MODELS,
      kind: "more",
      depth: 3,
      tone: "idle",
      packets: 0,
      children: [],
    });
  }
  if (selector.children.length === 0) {
    selector.children.push({
      key: EMPTY_MODELS,
      kind: "empty",
      depth: 3,
      tone: "idle",
      packets: 0,
      children: [],
    });
  }
  return { root: you, selector, hasWorkers };
}

function eachEdge(
  node: LayoutNode,
  visit: (from: LayoutNode, to: LayoutNode) => void,
): void {
  for (const child of node.children) {
    visit(node, child);
    eachEdge(child, visit);
  }
}

function collectOrder(node: LayoutNode, order: string[]): void {
  order.push(node.key);
  for (const child of node.children) {
    collectOrder(child, order);
  }
}

function cubicLength(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
): number {
  let length = 0;
  let px = x0;
  let py = y0;
  for (let i = 1; i <= 16; i += 1) {
    const t = i / 16;
    const u = 1 - t;
    const x = u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3;
    const y = u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3;
    length += Math.hypot(x - px, y - py);
    px = x;
    py = y;
  }
  return length;
}

function edgeView(
  from: LayoutNode,
  to: LayoutNode,
  path: string,
  arrow: string,
  length: number,
): EdgeView {
  return {
    id: `${from.key}->${to.key}`,
    from: from.key,
    to: to.key,
    tone: to.tone,
    path,
    arrow,
    length,
    packets: to.tone === "active" ? to.packets : 0,
  };
}

function horizontalEdge(from: LayoutNode, to: LayoutNode, a: Box, b: Box): EdgeView {
  const sx = a.x + a.w;
  const sy = a.y + a.h / 2;
  const tx = b.x - 7;
  const ty = b.y + b.h / 2;
  const dx = Math.max(12, (tx - sx) * 0.5);
  return edgeView(
    from,
    to,
    `M ${n(sx)} ${n(sy)} C ${n(sx + dx)} ${n(sy)} ${n(tx - dx)} ${n(ty)} ${n(tx)} ${n(ty)}`,
    `M ${n(tx)} ${n(ty - 3.5)} L ${n(tx + 5.5)} ${n(ty)} L ${n(tx)} ${n(ty + 3.5)}`,
    cubicLength(sx, sy, sx + dx, sy, tx - dx, ty, tx, ty),
  );
}

function treeEdge(
  from: LayoutNode,
  to: LayoutNode,
  a: Box,
  b: Box,
  trunk: number,
  radius: number,
): EdgeView {
  const px = a.x + trunk;
  const py = a.y + a.h;
  const cy = b.y + b.h / 2;
  const tx = b.x - 7;
  const r = Math.min(radius, Math.max(0, (cy - py) / 2), Math.max(0, tx - px) / 2);
  return edgeView(
    from,
    to,
    `M ${n(px)} ${n(py)} V ${n(cy - r)} Q ${n(px)} ${n(cy)} ${n(px + r)} ${n(cy)} H ${n(tx)}`,
    `M ${n(tx)} ${n(cy - 3.5)} L ${n(tx + 5.5)} ${n(cy)} L ${n(tx)} ${n(cy + 3.5)}`,
    Math.max(0, cy - r - py) + r * 1.5708 + Math.max(0, tx - px - r),
  );
}

interface Placed {
  node: LayoutNode;
  top: number;
}

interface Block {
  node: LayoutNode;
  top: number;
  height: number;
  kids: Placed[];
}

function layoutHorizontal(tree: LayoutTree, width: number): GraphLayout {
  const gap = COLUMN_GAP;
  const extra = Math.max(0, width - 4 * gap - MIN_W_SUM);
  const widths = {
    you: MIN_W.you + Math.floor(extra * WEIGHT.you),
    router: MIN_W.router + Math.floor(extra * WEIGHT.router),
    selector: MIN_W.selector + Math.floor(extra * WEIGHT.selector),
    model: MIN_W.model + Math.floor(extra * WEIGHT.model),
    workers: MIN_W.workers + Math.floor(extra * WEIGHT.workers),
  };
  const xs = {
    you: 0,
    router: widths.you + gap,
    selector: 0,
    model: 0,
    workers: 0,
  };
  xs.selector = xs.router + widths.router + gap;
  xs.model = xs.selector + widths.selector + gap;
  xs.workers = xs.model + widths.model + gap;

  // Each model with its Workers forms one block spanning the last two columns.
  const blocks: Block[] = [];
  let cursor = 0;
  for (const node of tree.selector.children) {
    const kidsHeight = node.children.reduce(
      (sum, child) => sum + NODE_H[child.kind] + ROW_GAP,
      -ROW_GAP,
    );
    const height = Math.max(NODE_H[node.kind], kidsHeight);
    let kidTop = cursor + (height - kidsHeight) / 2;
    const kids: Placed[] = [];
    for (const child of node.children) {
      kids.push({ node: child, top: kidTop });
      kidTop += NODE_H[child.kind] + ROW_GAP;
    }
    blocks.push({ node, top: cursor, height, kids });
    cursor += height + BLOCK_GAP;
  }
  const stackHeight = blocks.length > 0 ? cursor - BLOCK_GAP : 0;
  const height = Math.max(stackHeight, NODE_H.you, NODE_H.router, NODE_H.selector);

  const boxes: Record<string, Box> = {};
  const put = (key: string, x: number, top: number, w: number, h: number): void => {
    boxes[key] = { x, y: Math.round(top), w, h };
  };
  put(NODE_YOU, xs.you, (height - NODE_H.you) / 2, widths.you, NODE_H.you);
  put(NODE_ROUTER, xs.router, (height - NODE_H.router) / 2, widths.router, NODE_H.router);
  put(
    NODE_SELECTOR,
    xs.selector,
    (height - NODE_H.selector) / 2,
    widths.selector,
    NODE_H.selector,
  );
  for (const block of blocks) {
    const nodeHeight = NODE_H[block.node.kind];
    put(
      block.node.key,
      xs.model,
      block.top + (block.height - nodeHeight) / 2,
      widths.model,
      nodeHeight,
    );
    for (const kid of block.kids) {
      put(kid.node.key, xs.workers, kid.top, widths.workers, NODE_H[kid.node.kind]);
    }
  }
  if (!tree.hasWorkers) {
    put(
      EMPTY_WORKERS,
      xs.workers,
      (height - NODE_H.empty) / 2,
      widths.workers,
      NODE_H.empty,
    );
  }

  const edges: EdgeView[] = [];
  const labels: EdgeLabel[] = [];
  eachEdge(tree.root, (from, to) => {
    const a = boxes[from.key];
    const b = boxes[to.key];
    if (a === undefined || b === undefined) {
      return;
    }
    edges.push(horizontalEdge(from, to, a, b));
    if (to.label !== undefined) {
      labels.push({
        text: to.label,
        x: (a.x + a.w + b.x) / 2,
        y: a.y + a.h / 2 - 17,
        align: "center",
      });
    }
  });
  const order: string[] = [];
  collectOrder(tree.root, order);
  if (!tree.hasWorkers) {
    order.push(EMPTY_WORKERS);
  }
  return { orientation: "horizontal", width, height, boxes, order, edges, labels };
}

function layoutTree(tree: LayoutTree, width: number): GraphLayout {
  const wide = width >= 560;
  const indent = wide ? 30 : 24;
  const trunk = wide ? 12 : 8;
  const radius = wide ? 8 : 6;
  const boxes: Record<string, Box> = {};
  const edges: EdgeView[] = [];
  const labels: EdgeLabel[] = [];
  const order: string[] = [];
  let cursor = 0;
  const walk = (node: LayoutNode, parent: LayoutNode | undefined): void => {
    const h = NODE_H[node.kind];
    const x = node.depth * indent;
    boxes[node.key] = { x, y: cursor, w: width - x, h };
    order.push(node.key);
    if (parent !== undefined) {
      const a = boxes[parent.key];
      const b = boxes[node.key];
      if (a !== undefined && b !== undefined) {
        edges.push(treeEdge(parent, node, a, b, trunk, radius));
        if (node.label !== undefined) {
          labels.push({ text: node.label, x: a.x + trunk + 10, y: a.y + a.h + 1, align: "start" });
        }
      }
    }
    cursor += h + TREE_GAP;
    for (const child of node.children) {
      walk(child, node);
    }
  };
  walk(tree.root, undefined);
  return {
    orientation: "tree",
    width,
    height: Math.max(0, cursor - TREE_GAP),
    boxes,
    order,
    edges,
    labels,
  };
}

/**
 * Places the routing tree for a container `width` in pixels: a
 * left-to-right diagram from {@link HORIZONTAL_MIN_WIDTH} up, an
 * indented tree below it.
 */
export function layoutGraph(model: RoutingModel, width: number): GraphLayout {
  const safeWidth = Math.max(240, Math.floor(width));
  const tree = buildTree(model);
  return safeWidth >= HORIZONTAL_MIN_WIDTH
    ? layoutHorizontal(tree, safeWidth)
    : layoutTree(tree, safeWidth);
}
