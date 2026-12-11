import type { TextareaRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useEffect, useRef, useState } from "react";
import { formatElapsed, type TuiApp, type WorkerView } from "./state.ts";

/**
 * Fullscreen OpenTUI layout (V1-17 upgrade): message stream with folded
 * system/tool lines on the left, a Workers/context sidebar on the
 * right, multiline composer at the bottom, and a status bar. All state
 * lives in {@link TuiApp} (`state.ts`); this component only renders it.
 */

const STATE_COLORS: Readonly<Record<string, string>> = {
  queued: "#80868b",
  running: "#79c0ff",
  done: "#7ee787",
  failed: "#ff7b72",
  timed_out: "#ffa657",
};

function truncate(text: string, max: number): string {
  const flat = text.replaceAll("\n", " ");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function WorkerCard(props: { worker: WorkerView; elapsed: string; outputChars: number }) {
  const { worker, elapsed, outputChars } = props;
  const label =
    worker.kind === "acp"
      ? `acp${worker.harness ? `/${worker.harness}` : ""}`
      : "subagent";
  return (
    <box style={{ flexDirection: "column", marginTop: 1 }}>
      <text>
        <span fg="#d0d7de">{label} </span>
        <span fg="#80868b">{worker.workItemId.slice(0, 8)}</span>
      </text>
      <text fg="#a8adb5">{worker.modelId ?? "no model"}</text>
      <text fg={STATE_COLORS[worker.state] ?? "#d0d7de"}>
        {worker.state} · {elapsed}
      </text>
      {outputChars > 0 ? (
        <text fg="#666">output ~{outputChars} chars</text>
      ) : null}
    </box>
  );
}

export function AnonTuiApp(props: { state: TuiApp; onQuit: () => void }) {
  const { state, onQuit } = props;
  const [, setTick] = useState(0);
  const textareaRef = useRef<TextareaRenderable>(null);
  const { width, height } = useTerminalDimensions();

  useEffect(() => {
    const unsubscribe = state.addChangeListener(() => {
      setTick((tick) => tick + 1);
    });
    const timer = setInterval(() => {
      setTick((tick) => tick + 1);
    }, 1000);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [state]);

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      onQuit();
      return;
    }
    if (key.ctrl && key.name === "o") {
      state.toggleExpanded();
    }
  });

  const submitFromTextarea = (): void => {
    const text = textareaRef.current?.plainText ?? "";
    if (state.submitText(text)) {
      textareaRef.current?.setText("");
    }
  };

  const sessionLabel =
    state.sessionId !== undefined ? state.sessionId.slice(0, 8) : "no session";
  const activeWorkers = [...state.workers.values()].filter(
    (worker) => worker.state === "queued" || worker.state === "running",
  ).length;
  const contextTokens = state.estimateContextTokens();

  return (
    <box style={{ width, height, flexDirection: "column" }}>
      <box style={{ flexDirection: "row", flexGrow: 1, minHeight: 0 }}>
        <box
          style={{
            flexGrow: 1,
            flexDirection: "column",
            paddingLeft: 1,
            paddingRight: 1,
            minWidth: 0,
          }}
        >
          <text>
            <span fg="#7aa2f7">
              <b>anon</b>
            </span>
            <span fg="#666">{`  ${sessionLabel}`}</span>
          </text>
          <scrollbox style={{ flexGrow: 1 }} stickyScroll={true} stickyStart="bottom">
            {state.transcript.length === 0 ? (
              <text fg="#666">No messages yet — type below and press enter.</text>
            ) : (
              state.transcript.map((line, index) => {
                if (line.kind === "user") {
                  return (
                    <box
                      key={index}
                      style={{
                        border: true,
                        borderStyle: "single",
                        borderColor: "#3b82f6",
                        paddingLeft: 1,
                        paddingRight: 1,
                        marginTop: 1,
                      }}
                    >
                      <text fg="#d0d7de">{line.text}</text>
                    </box>
                  );
                }
                if (line.kind === "system") {
                  return state.expanded ? (
                    <text key={index} fg="#a8adb5">
                      {line.text}
                    </text>
                  ) : (
                    <text key={index} fg="#80868b">
                      {`▸ ${truncate(line.text, 90)}`}
                    </text>
                  );
                }
                return (
                  <box key={index} style={{ paddingLeft: 1, marginTop: 1 }}>
                    <text fg="#e6edf3">{line.text}</text>
                  </box>
                );
              })
            )}
          </scrollbox>
          <box
            style={{
              border: true,
              borderStyle: "rounded",
              borderColor: "#444c56",
              paddingLeft: 1,
              paddingRight: 1,
              height: 5,
              marginTop: 1,
            }}
          >
            <textarea
              ref={textareaRef}
              focused={true}
              placeholder="Message the Router… (enter send · shift+enter newline)"
              keyBindings={[
                { name: "return", action: "submit" },
                { name: "return", shift: true, action: "newline" },
              ]}
              onSubmit={submitFromTextarea}
              style={{ height: 3 }}
            />
          </box>
        </box>
        <box
          style={{
            width: 36,
            flexDirection: "column",
            paddingLeft: 1,
            paddingRight: 1,
          }}
        >
          <text fg="#d0d7de">
            <b>Workers</b>
          </text>
          {state.workers.size === 0 ? (
            <text fg="#666">(no workers)</text>
          ) : (
            [...state.workers.values()].map((worker) => (
              <WorkerCard
                key={worker.workItemId}
                worker={worker}
                elapsed={state.elapsedOf(worker)}
                outputChars={state.workerOutputs.get(worker.workItemId)?.length ?? 0}
              />
            ))
          )}
          <text style={{ marginTop: 1 }} fg="#d0d7de">
            <b>Context</b>
          </text>
          <text fg="#a8adb5">{`~${contextTokens} tok (est.)`}</text>
          <text fg="#666">{`${state.transcript.length} messages`}</text>
          <text fg="#666">{`output chars shown per worker`}</text>
          <text style={{ marginTop: 1 }} fg="#666">
            {state.expanded ? "ctrl-o collapse events" : "ctrl-o expand events"}
          </text>
        </box>
      </box>
      <box style={{ height: 1, paddingLeft: 1 }}>
        <text fg="#80868b">
          {`${state.busy ? "● running" : "○ idle"} · ${activeWorkers} active · ~${contextTokens} tok · enter send · shift+enter newline · ctrl-o ${state.expanded ? "collapse" : "expand"} · ctrl-c quit`}
        </text>
      </box>
    </box>
  );
}

export { formatElapsed };
