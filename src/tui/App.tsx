import type { TextareaRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { filterCommands, parseSlashInput } from "./commands.ts";
import { formatElapsed, type TuiApp, type WorkerView } from "./state.ts";

/**
 * Fullscreen OpenTUI layout (V1-17 upgrade): message stream with folded
 * system/tool lines on the left, a Workers/context sidebar on the
 * right, multiline composer at the bottom, and a status bar. Typing
 * `/xxx` in the composer (or pressing ctrl+p) opens the command menu:
 * arrows navigate, Tab completes the selected command into the input,
 * Enter executes it instead of sending a message. All state lives in
 * {@link TuiApp} (`state.ts`); this component only renders it.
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
  const [draft, setDraft] = useState("");
  const [paletteMode, setPaletteMode] = useState<"ctrl-p" | null>(null);
  const [selected, setSelected] = useState(0);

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

  const slashQuery = parseSlashInput(draft)?.name ?? "";
  const effectiveMode =
    paletteMode ?? (draft.startsWith("/") ? "slash" : null);
  const query = effectiveMode === "ctrl-p" ? draft.replace(/^\//, "") : slashQuery;
  const filtered = useMemo(() => filterCommands(query), [query]);
  const menuActive = effectiveMode !== null;
  const clampedSelected =
    filtered.length === 0 ? 0 : Math.min(selected, filtered.length - 1);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  const completeSelected = (): void => {
    const command = filtered[clampedSelected];
    if (command === undefined) {
      return;
    }
    const completed = `${command.name} `;
    textareaRef.current?.setText(completed);
    setDraft(completed);
    setSelected(0);
  };

  const executeSelected = (): void => {
    const command = filtered[clampedSelected];
    if (command === undefined) {
      return;
    }
    const parsed = parseSlashInput(draft);
    const args = parsed?.name === command.name.slice(1) ? parsed.args : "";
    textareaRef.current?.setText("");
    setDraft("");
    setPaletteMode(null);
    setSelected(0);
    void state.executeCommand(command.name.slice(1), args).then((result) => {
      if (result === "quit") {
        onQuit();
      }
    });
  };

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      onQuit();
      return;
    }
    if (key.ctrl && key.name === "p") {
      setPaletteMode("ctrl-p");
      setSelected(0);
      return;
    }
    if (key.ctrl && key.name === "o") {
      state.toggleExpanded();
      return;
    }
    if (!menuActive) {
      return;
    }
    if (key.name === "tab") {
      key.preventDefault();
      key.stopPropagation();
      completeSelected();
    } else if (key.name === "down") {
      key.preventDefault();
      key.stopPropagation();
      setSelected((current) =>
        filtered.length === 0 ? 0 : (current + 1) % filtered.length,
      );
    } else if (key.name === "up") {
      key.preventDefault();
      key.stopPropagation();
      setSelected((current) =>
        filtered.length === 0
          ? 0
          : (current - 1 + filtered.length) % filtered.length,
      );
    } else if (key.name === "escape") {
      key.preventDefault();
      key.stopPropagation();
      if (effectiveMode === "ctrl-p") {
        setPaletteMode(null);
      } else {
        textareaRef.current?.setText("");
        setDraft("");
      }
    }
  });

  const submitFromTextarea = (): void => {
    if (menuActive) {
      executeSelected();
      return;
    }
    const text = textareaRef.current?.plainText ?? "";
    if (state.submitText(text)) {
      textareaRef.current?.setText("");
      setDraft("");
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
          <scrollbox
            style={{ flexGrow: 1, minHeight: 0 }}
            stickyScroll={true}
            stickyStart="bottom"
          >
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
          {menuActive ? (
            <box
              style={{
                border: true,
                borderStyle: "single",
                borderColor: "#444c56",
                paddingLeft: 1,
                paddingRight: 1,
                marginTop: 1,
                flexShrink: 0,
              }}
            >
              <text fg="#80868b">
                {effectiveMode === "ctrl-p"
                  ? "Commands — type to filter · enter run · esc close"
                  : "Commands"}
              </text>
              {filtered.length === 0 ? (
                <text fg="#666">No matching commands</text>
              ) : (
                filtered.slice(0, 8).map((command, index) => (
                  <text
                    key={command.name}
                    fg={index === clampedSelected ? "#79c0ff" : "#d0d7de"}
                  >{`${index === clampedSelected ? "▸ " : "  "}${command.name}  ${command.description}`}</text>
                ))
              )}
            </box>
          ) : null}
          <box
            style={{
              border: true,
              borderStyle: "rounded",
              borderColor: "#444c56",
              paddingLeft: 1,
              paddingRight: 1,
              height: 5,
              marginTop: 1,
              flexShrink: 0,
            }}
          >
            <textarea
              ref={textareaRef}
              focused={true}
              placeholder="Message the Router… (enter send · shift+enter newline · / commands · ctrl+p menu)"
              keyBindings={[
                { name: "return", action: "submit" },
                { name: "return", shift: true, action: "newline" },
              ]}
              onContentChange={() => {
                setDraft(textareaRef.current?.plainText ?? "");
              }}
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
          {`${state.busy ? "● running" : "○ idle"} · ${activeWorkers} active · ~${contextTokens} tok · enter send · shift+enter newline · / commands · ctrl+p menu · ctrl-o ${state.expanded ? "collapse" : "expand"} · ctrl-c quit`}
        </text>
      </box>
    </box>
  );
}

export { formatElapsed };
