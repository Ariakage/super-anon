/** @jsxImportSource react */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { AnonSettings, ModelEntry } from "../protocol/index.ts";
import {
  EMPTY_MODELS,
  EMPTY_WORKERS,
  MORE_MODELS,
  NODE_ROUTER,
  NODE_SELECTOR,
  NODE_YOU,
  buildRoutingModel,
  layoutGraph,
  type Box,
  type EdgeView,
  type ModelNode,
  type RouterPhase,
  type RoutingModel,
  type WorkerNode,
} from "./routing-model.ts";
import {
  formatElapsed,
  plural,
  type FeedEntry,
  type WebUiState,
} from "./view.ts";

/** Width used before the container has been measured (server render). */
const DEFAULT_WIDTH = 720;
const STREAM_ROWS = 10;
/** Entries younger than this are highlighted as they arrive. */
const FRESH_MS = 1500;

const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

/** Badge style for a Worker state (queued, running, done, failed, timed_out). */
export function stateBadgeClass(state: string): string {
  if (state === "running") {
    return "badge badge-accent";
  }
  if (state === "done") {
    return "badge badge-ok";
  }
  if (state === "failed" || state === "timed_out") {
    return "badge badge-err";
  }
  return "badge";
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = (): void => {
      setReduced(query.matches);
    };
    update();
    query.addEventListener("change", update);
    return () => {
      query.removeEventListener("change", update);
    };
  }, []);
  return reduced;
}

function phaseBadge(phase: RouterPhase): { cls: string; label: string } {
  switch (phase) {
    case "answering":
      return { cls: "badge badge-accent", label: "streaming" };
    case "dispatching":
      return { cls: "badge badge-accent", label: "dispatching" };
    case "thinking":
      return { cls: "badge", label: "thinking" };
    default:
      return { cls: "badge", label: "idle" };
  }
}

function phaseText(model: RoutingModel): string {
  switch (model.router.phase) {
    case "answering":
      return "streaming the answer";
    case "dispatching":
      return `waiting on ${plural(model.router.activeWorkers, "worker")}`;
    case "thinking":
      return "thinking…";
    default:
      return model.router.modelId === undefined ? "no router model set" : "idle";
  }
}

function modelStatusBadge(model: ModelNode): { cls: string; label: string } {
  switch (model.status) {
    case "running":
      return { cls: "badge badge-accent", label: `running ×${model.running}` };
    case "queued":
      return { cls: "badge", label: `queued ×${model.queued}` };
    case "picked":
      return { cls: "badge badge-accent", label: "picked" };
    case "offline":
      return { cls: "badge badge-err", label: "offline" };
    default:
      return { cls: "badge", label: "idle" };
  }
}

/** Compact age for a node line: "2.4s ago", "13s ago", "2m ago", "1h ago". */
function shortAge(ms: number | undefined): string {
  if (ms === undefined) {
    return "";
  }
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10) {
    return seconds.toFixed(1) + "s ago";
  }
  if (seconds < 60) {
    return Math.round(seconds) + "s ago";
  }
  if (seconds < 3600) {
    return Math.round(seconds / 60) + "m ago";
  }
  return Math.round(seconds / 3600) + "h ago";
}

function clock(ms: number): string {
  if (ms <= 0) {
    return "--:--:--";
  }
  const date = new Date(ms);
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function NodeShell(props: { box: Box; tone: string | undefined; children: ReactNode }) {
  return (
    <div
      className={props.tone !== undefined ? `rnode ${props.tone}` : "rnode"}
      style={{
        left: props.box.x,
        top: props.box.y,
        width: props.box.w,
        height: props.box.h,
      }}
    >
      {props.children}
    </div>
  );
}

function SourceCard(props: { box: Box; model: RoutingModel }) {
  const { source } = props.model;
  return (
    <NodeShell box={props.box} tone={source.active ? "rnode-active" : undefined}>
      <div className="rnode-head">
        <span className="rnode-title">You</span>
        <span className={source.active ? "dot dot-live" : "dot"} />
      </div>
      <div className="rnode-line rnode-mono" title="chat · telegram · lark">
        {source.sessionId !== undefined ? source.sessionId.slice(0, 8) : "no session"}
      </div>
      <div className="rnode-line rnode-dim">{source.active ? "waiting…" : "idle"}</div>
    </NodeShell>
  );
}

function RouterCard(props: { box: Box; model: RoutingModel }) {
  const { router } = props.model;
  const badge = phaseBadge(router.phase);
  const modelLabel = router.modelId ?? "no router model set";
  return (
    <NodeShell
      box={props.box}
      tone={router.phase === "idle" ? undefined : "rnode-active"}
    >
      <div className="rnode-head">
        <span className="rnode-title">Router</span>
        <span className={badge.cls}>{badge.label}</span>
      </div>
      <div
        className="rnode-id"
        title={router.effort !== undefined ? `${modelLabel} · effort ${router.effort}` : modelLabel}
      >
        {modelLabel}
      </div>
      <div className="rnode-line">{phaseText(props.model)}</div>
      <div className="rnode-tail" title={router.tail}>
        <span className="rnode-tail-text">{router.tail}</span>
        {router.streaming && <span className="rcaret" />}
      </div>
    </NodeShell>
  );
}

function SelectorCard(props: { box: Box; model: RoutingModel }) {
  const { selector } = props.model;
  const decided = selector.taskType !== undefined;
  const headline = decided
    ? `${selector.taskType} → ${selector.pick ?? "no pick"}`
    : "no selection yet";
  return (
    <NodeShell box={props.box} tone={selector.fresh ? "rnode-active" : undefined}>
      <div className="rnode-head">
        <span className="rnode-title">Model selector</span>
        {selector.fresh && <span className="dot dot-live" />}
      </div>
      <div className="rnode-line" title={headline}>
        {headline}
      </div>
      <div className="rnode-line">
        {decided
          ? `${plural(selector.candidates, "candidate")} · ${shortAge(selector.agoMs)}`
          : "ranks the registry per subtask"}
      </div>
      <div className="rnode-line rnode-dim" title={selector.reasons}>
        {selector.reasons !== "" ? selector.reasons : "score = benchmarks − cost/latency"}
      </div>
    </NodeShell>
  );
}

function ModelCard(props: { box: Box; model: ModelNode; fresh: boolean }) {
  const model = props.model;
  const badge = modelStatusBadge(model);
  const tone =
    model.running > 0
      ? "rnode-active"
      : model.picked
        ? props.fresh
          ? "rnode-active rnode-fresh"
          : "rnode-pick"
        : model.status === "offline"
          ? "rnode-offline"
          : undefined;
  return (
    <NodeShell box={props.box} tone={tone}>
      <div className="rnode-id" title={model.id}>
        {model.id}
      </div>
      <div className="rnode-chips">
        <span className={badge.cls}>{badge.label}</span>
        {model.isRouter && <span className="rchip">router</span>}
        {model.reachable === true && <span className="rchip rchip-ok">online</span>}
        {model.reachable === false && model.status !== "offline" && (
          <span className="rchip rchip-err">offline</span>
        )}
      </div>
      {model.synthetic ? null : model.rank !== undefined ? (
        <div className="rscore">
          <span>#{model.rank}</span>
          <span className="rscore-bar">
            <span style={{ width: `${Math.max(2, model.scoreRatio * 100)}%` }} />
          </span>
          <span className="rscore-num">
            {model.score !== undefined ? model.score.toFixed(3) : "—"}
          </span>
        </div>
      ) : (
        <div className="rnode-line rnode-dim">not in the latest ranking</div>
      )}
      <div className="rnode-line" title={model.meta}>
        {model.meta}
      </div>
    </NodeShell>
  );
}

function WorkerCard(props: { box: Box; worker: WorkerNode }) {
  const worker = props.worker;
  const tone =
    worker.state === "running"
      ? "rnode-active"
      : worker.state === "done"
        ? "rnode-ok"
        : worker.state === "failed" || worker.state === "timed_out"
          ? "rnode-err"
          : undefined;
  const target = `${worker.kindLabel} · ${worker.modelId ?? "—"}`;
  const tail =
    worker.tail !== "" ? worker.tail : worker.state === "queued" ? "waiting for a slot" : "—";
  return (
    <NodeShell box={props.box} tone={tone}>
      <div className="rnode-head">
        <span className="rnode-id" title={worker.workItemId}>
          {worker.shortId}
        </span>
        <span className={stateBadgeClass(worker.state)}>{worker.state}</span>
      </div>
      <div className="rnode-row">
        <span className="rnode-line" title={target}>
          {target}
        </span>
        <span className="rnode-elapsed">{worker.elapsed}</span>
      </div>
      <div className="rnode-tail" title={worker.tail}>
        <span className="rnode-tail-text">{tail}</span>
        {worker.streaming && <span className="rcaret" />}
      </div>
    </NodeShell>
  );
}

function NoteCard(props: { box: Box; text: string; title: string | undefined }) {
  return (
    <NodeShell box={props.box} tone="rnode-note">
      <span className="rnode-line" title={props.title}>
        {props.text}
      </span>
    </NodeShell>
  );
}

function Edge(props: { edge: EdgeView; reducedMotion: boolean }) {
  const { edge } = props;
  const streaming = edge.tone === "active";
  const duration = Number(Math.max(1.2, edge.length / 70).toFixed(2));
  return (
    <g className={`rtone-${edge.tone}`}>
      <path className="redge" d={edge.path} />
      <path className="rarrow" d={edge.arrow} />
      {streaming && <path className="redge-flow" d={edge.path} />}
      {streaming &&
        !props.reducedMotion &&
        Array.from({ length: edge.packets }, (_, index) => (
          <circle key={index} className="rpacket" r={2.5}>
            <animateMotion
              dur={`${duration}s`}
              begin={`${(-index * duration) / edge.packets}s`}
              repeatCount="indefinite"
              path={edge.path}
            />
          </circle>
        ))}
    </g>
  );
}

export interface RoutingGraphProps {
  state: WebUiState;
  settings: AnonSettings | undefined;
  models: readonly ModelEntry[];
  reachableModelIds: readonly string[];
  harnessNames: readonly string[];
  /** Fixed clock for tests; defaults to now. */
  nowMs?: number;
  /** Fixed container width for tests; defaults to the measured width. */
  width?: number;
}

/**
 * The Routing page's live diagram: You → Router → model selector →
 * models → Workers, with each model's current status on its node.
 * Active edges stream (marching dots and moving packets) and the
 * Router and Worker nodes show the tail of what they are streaming.
 * In narrow windows the same tree is drawn indented, top to bottom.
 */
export function RoutingGraph(props: RoutingGraphProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [measured, setMeasured] = useState(0);
  useIsomorphicLayoutEffect(() => {
    const element = wrapRef.current;
    if (element === null || props.width !== undefined) {
      return;
    }
    const update = (): void => {
      setMeasured(element.clientWidth);
    };
    update();
    if (typeof ResizeObserver !== "function") {
      return;
    }
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [props.width]);

  const reducedMotion = useReducedMotion();
  const nowMs = props.nowMs ?? Date.now();
  const model = buildRoutingModel({
    state: props.state,
    settings: props.settings,
    models: props.models,
    reachableModelIds: props.reachableModelIds,
    nowMs,
  });
  const width = props.width ?? (measured > 0 ? measured : DEFAULT_WIDTH);
  const layout = layoutGraph(model, width);
  const modelById = new Map(model.models.map((entry) => [entry.id, entry]));
  const workerById = new Map(
    model.models.flatMap((entry) =>
      entry.workers.map((worker) => [worker.workItemId, worker] as const),
    ),
  );

  const renderNode = (key: string): ReactNode => {
    const box = layout.boxes[key];
    if (box === undefined) {
      return null;
    }
    if (key === NODE_YOU) {
      return <SourceCard key={key} box={box} model={model} />;
    }
    if (key === NODE_ROUTER) {
      return <RouterCard key={key} box={box} model={model} />;
    }
    if (key === NODE_SELECTOR) {
      return <SelectorCard key={key} box={box} model={model} />;
    }
    if (key === MORE_MODELS) {
      return (
        <NoteCard
          key={key}
          box={box}
          text={`+${plural(model.hiddenModels, "more model")}`}
          title={undefined}
        />
      );
    }
    if (key === EMPTY_MODELS) {
      return (
        <NoteCard
          key={key}
          box={box}
          text="no models yet"
          title="Add a model on the Models page, or configure a provider endpoint."
        />
      );
    }
    if (key === EMPTY_WORKERS) {
      return (
        <NoteCard
          key={key}
          box={box}
          text="no workers yet"
          title="Workers appear here when the Router dispatches subtasks."
        />
      );
    }
    if (key.startsWith("more:workers:")) {
      const parent = modelById.get(key.slice("more:workers:".length));
      return (
        <NoteCard
          key={key}
          box={box}
          text={`+${plural(parent?.hiddenWorkers ?? 0, "more worker")}`}
          title={undefined}
        />
      );
    }
    if (key.startsWith("model:")) {
      const node = modelById.get(key.slice("model:".length));
      return node !== undefined ? (
        <ModelCard key={key} box={box} model={node} fresh={model.selector.fresh} />
      ) : null;
    }
    if (key.startsWith("worker:")) {
      const worker = workerById.get(key.slice("worker:".length));
      return worker !== undefined ? (
        <WorkerCard key={key} box={box} worker={worker} />
      ) : null;
    }
    return null;
  };

  const { totals } = model;
  const workerCount = totals.running + totals.queued + totals.done + totals.failed;
  return (
    <div className="rgraph" ref={wrapRef}>
      <div
        className="rgraph-canvas"
        role="group"
        aria-label="Live routing graph"
        data-orientation={layout.orientation}
        style={{ width: layout.width, height: layout.height }}
      >
        <svg
          className="redges"
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          aria-hidden="true"
          focusable="false"
        >
          {layout.edges.map((edge) => (
            <Edge key={edge.id} edge={edge} reducedMotion={reducedMotion} />
          ))}
        </svg>
        {layout.labels.map((label) => (
          <span
            key={label.text}
            className={
              label.align === "center" ? "redge-label" : "redge-label redge-label-start"
            }
            style={{ left: label.x, top: label.y }}
          >
            {label.text}
          </span>
        ))}
        {layout.order.map(renderNode)}
      </div>
      <div className="flow-meta">
        <span className="badge">native workers: registry models</span>
        {props.harnessNames.length === 0 ? (
          <span className="badge">acp harnesses: none configured</span>
        ) : (
          props.harnessNames.map((name) => (
            <span key={name} className="badge">
              acp/{name}
            </span>
          ))
        )}
        {workerCount > 0 && (
          <span className="badge">
            {plural(totals.running + totals.queued, "active worker")} · {totals.done} done ·{" "}
            {totals.failed} failed
          </span>
        )}
        <span className="badge">
          session: {model.source.sessionId?.slice(0, 8) ?? "pick one in Chat"}
        </span>
        <span className={model.source.active ? "badge badge-ok" : "badge"}>
          {model.source.active ? "running" : model.source.status}
        </span>
      </div>
    </div>
  );
}

/**
 * The Routing page's live stream: routing events as they arrive,
 * newest first, each highlighted for a moment when it lands.
 */
export function StreamFeed(props: {
  entries: readonly FeedEntry[];
  live: boolean;
  nowMs: number;
}) {
  const rows = [...props.entries].reverse().slice(0, STREAM_ROWS);
  return (
    <section className="panel">
      <div className="rstream-head">
        <h2 className="panel-title">Live stream</h2>
        <span className="badge">
          <span className={props.live ? "dot dot-live" : "dot"} />
          {props.live ? "streaming" : "idle"}
        </span>
        <span className="rstream-count">{plural(props.entries.length, "event")}</span>
      </div>
      {rows.length === 0 ? (
        <div className="empty">
          No events yet — send a message in Chat; Router decisions, model picks and
          Worker events appear here as they stream in.
        </div>
      ) : (
        <ol className="rfeed">
          {rows.map((entry) => (
            <li
              key={entry.sequence}
              className={`rfeed-row rfeed-${entry.tone}${
                props.nowMs - entry.atMs < FRESH_MS ? " rfeed-fresh" : ""
              }`}
            >
              <span className="rfeed-time">{clock(entry.atMs)}</span>
              <span className="rfeed-kind">{entry.kind}</span>
              <span className="rfeed-text" title={entry.text}>
                {entry.text}
              </span>
              <span className="rfeed-age">{formatElapsed(props.nowMs - entry.atMs)} ago</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
