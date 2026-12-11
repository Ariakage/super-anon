import type { KeyEvent, TextareaRenderable } from "@opentui/core";
import { flushSync, useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AnonSettings, ModelEntry } from "../protocol/index.ts";
import { REASONING_EFFORTS } from "../protocol/index.ts";
import { filterCommands, parseSlashInput } from "./commands.ts";
import { formatElapsed, type TuiApp, type WorkerView } from "./state.ts";

/**
 * Fullscreen OpenTUI layout (V1-17 upgrade): message stream with folded
 * system/tool lines on the left, a Workers/context sidebar on the
 * right, multiline composer at the bottom, and a status bar. Typing
 * `/xxx` in the composer (or pressing ctrl+p) opens the command menu:
 * arrows navigate, Tab completes the selected command into the input,
 * Enter executes it instead of sending a message. `/model`, `/settings`
 * and `/models` open modal dialogs for Router/effort/tags/scores.
 * All state lives in {@link TuiApp} (`state.ts`); this component renders it.
 */

const STATE_COLORS: Readonly<Record<string, string>> = {
  queued: "#80868b",
  running: "#79c0ff",
  done: "#7ee787",
  failed: "#ff7b72",
  timed_out: "#ffa657",
};

const EFFORT_CHOICES = ["", ...REASONING_EFFORTS] as const;
type EffortChoice = (typeof EFFORT_CHOICES)[number];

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

type ModalKind = "settings" | "models" | "edit-model";
type SettingsField = "model" | "effort" | "save" | "cancel";
const SETTINGS_FIELDS: readonly SettingsField[] = ["model", "effort", "save", "cancel"];

export function AnonTuiApp(props: { state: TuiApp; onQuit: () => void }) {
  const { state, onQuit } = props;
  const [, setTick] = useState(0);
  const textareaRef = useRef<TextareaRenderable>(null);
  const { width, height } = useTerminalDimensions();
  const [draft, setDraft] = useState("");
  const [paletteMode, setPaletteMode] = useState<"ctrl-p" | null>(null);
  const [selected, setSelected] = useState(0);

  // Modal (popup) state.
  const [modal, setModal] = useState<ModalKind | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [draftRouterIdx, setDraftRouterIdx] = useState(0);
  const [draftEffortIdx, setDraftEffortIdx] = useState(0);
  const [settingsFocus, setSettingsFocus] = useState<SettingsField>("model");
  const [modelIdx, setModelIdx] = useState(0);
  const [editingId, setEditingId] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [editEffortIdx, setEditEffortIdx] = useState(0);
  const [scoreDrafts, setScoreDrafts] = useState<Record<string, string>>({});
  const [newBenchName, setNewBenchName] = useState("");
  const [newBenchValue, setNewBenchValue] = useState("");
  const [editFocus, setEditFocus] = useState<string>("tags");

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
  const menuActive = effectiveMode !== null && modal === null;
  const clampedSelected =
    filtered.length === 0 ? 0 : Math.min(selected, filtered.length - 1);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  const editFields = useMemo(() => {
    const fields = ["tags", "effort"];
    for (const key of Object.keys(scoreDrafts)) {
      fields.push(`score:${key}`);
    }
    fields.push("addName", "addValue", "save", "cancel");
    return fields;
  }, [scoreDrafts]);

  const cycleSettingsFocus = (dir: 1 | -1): void => {
    const index = SETTINGS_FIELDS.indexOf(settingsFocus);
    const next =
      SETTINGS_FIELDS[(index + dir + SETTINGS_FIELDS.length) % SETTINGS_FIELDS.length];
    if (next !== undefined) {
      setSettingsFocus(next);
    }
  };

  const cycleEditFocus = (dir: 1 | -1): void => {
    const index = editFields.indexOf(editFocus);
    const current = index < 0 ? 0 : index;
    const next = editFields[(current + dir + editFields.length) % editFields.length];
    if (next !== undefined) {
      setEditFocus(next);
    }
  };

  const cycleEffort = (current: number, dir: 1 | -1): number =>
    (current + dir + EFFORT_CHOICES.length) % EFFORT_CHOICES.length;

  const openSettingsModal = async (preselect?: string): Promise<void> => {
    setModalError(null);
    let settings: AnonSettings = state.settings ?? {};
    try {
      settings = await state.loadSettings();
    } catch {
      // fall back to cache
    }
    let listed: { models: readonly ModelEntry[]; reachableModelIds: readonly string[] } | undefined;
    try {
      listed = await state.loadModels();
    } catch {
      listed = state.modelsCache;
    }
    const options: string[] = [];
    for (const id of listed?.reachableModelIds ?? []) {
      if (!options.includes(id)) options.push(id);
    }
    for (const model of listed?.models ?? []) {
      if (!options.includes(model.id)) options.push(model.id);
    }
    if (settings.routerModel !== undefined && !options.includes(settings.routerModel)) {
      options.unshift(settings.routerModel);
    }
    setModelOptions(options);
    const wanted = preselect ?? settings.routerModel;
    const routerIndex = wanted !== undefined ? options.indexOf(wanted) : -1;
    setDraftRouterIdx(routerIndex >= 0 ? routerIndex : 0);
    setDraftEffortIdx(
      Math.max(
        0,
        EFFORT_CHOICES.findIndex((choice) => choice === (settings.defaultEffort ?? "")),
      ),
    );
    setSettingsFocus("model");
    setModal("settings");
  };

  const openModelsModal = async (preselect?: string): Promise<void> => {
    setModalError(null);
    try {
      await state.loadModels();
    } catch {
      // cached models (if any) still render
    }
    const models = state.modelsCache?.models ?? [];
    const index =
      preselect !== undefined ? models.findIndex((m) => m.id === preselect) : -1;
    setModelIdx(index >= 0 ? index : 0);
    setModal("models");
  };

  const openEditModal = (entry: ModelEntry): void => {
    setModalError(null);
    setEditingId(entry.id);
    setTagsText((entry.tags ?? []).join(", "));
    setEditEffortIdx(
      Math.max(0, EFFORT_CHOICES.findIndex((choice) => choice === (entry.effort ?? ""))),
    );
    setScoreDrafts(
      Object.fromEntries(
        Object.entries(entry.benchmarks ?? {}).map(([key, value]) => [key, String(value)]),
      ),
    );
    setNewBenchName("");
    setNewBenchValue("");
    setEditFocus("tags");
    setModal("edit-model");
  };

  const saveSettingsModal = async (): Promise<void> => {
    const routerModel = modelOptions[draftRouterIdx];
    const effortChoice: EffortChoice = EFFORT_CHOICES[draftEffortIdx] ?? "";
    const next: AnonSettings = { ...(state.settings ?? {}) };
    if (routerModel !== undefined) {
      next.routerModel = routerModel;
    }
    if (effortChoice === "") {
      delete next.defaultEffort;
    } else {
      next.defaultEffort = effortChoice;
    }
    try {
      await state.saveSettings(next);
      setModal(null);
    } catch (error) {
      setModalError(error instanceof Error ? error.message : String(error));
    }
  };

  const saveEditModal = async (): Promise<void> => {
    const original =
      state.modelsCache?.models.find((m) => m.id === editingId) ?? { id: editingId };
    const benchmarks: Record<string, number> = {};
    for (const [key, raw] of Object.entries(scoreDrafts)) {
      if (raw.trim() === "") {
        continue;
      }
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) {
        setModalError(`score "${key}" must be a number >= 0`);
        return;
      }
      benchmarks[key] = value;
    }
    const addName = newBenchName.trim();
    if (addName !== "" || newBenchValue.trim() !== "") {
      const value = Number(newBenchValue);
      if (addName === "" || !Number.isFinite(value) || value < 0) {
        setModalError("new score needs both a name and a number >= 0");
        return;
      }
      benchmarks[addName] = value;
    }
    const tags = [
      ...new Set(
        tagsText
          .split(",")
          .map((tag) => tag.trim())
          .filter((tag) => tag.length > 0),
      ),
    ];
    const effortChoice: EffortChoice = EFFORT_CHOICES[editEffortIdx] ?? "";
    const entry: ModelEntry = { ...original };
    if (Object.keys(benchmarks).length > 0) {
      entry.benchmarks = benchmarks;
    } else {
      delete entry.benchmarks;
    }
    if (tags.length > 0) {
      entry.tags = tags;
    } else {
      delete entry.tags;
    }
    if (effortChoice === "") {
      delete entry.effort;
    } else {
      entry.effort = effortChoice;
    }
    try {
      await state.upsertModel(entry);
      setModalError(null);
      setModal("models");
    } catch (error) {
      setModalError(error instanceof Error ? error.message : String(error));
    }
  };

  const saveCurrentModal = (): void => {
    if (modal === "settings") {
      void saveSettingsModal();
    } else if (modal === "edit-model") {
      void saveEditModal();
    }
  };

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
    const args =
      parsed !== null && parsed !== undefined && parsed.name === command.name.slice(1)
        ? parsed.args
        : "";
    textareaRef.current?.setText("");
    setDraft("");
    setPaletteMode(null);
    setSelected(0);
    if (command.name === "/model" || command.name === "/settings") {
      void openSettingsModal(args !== "" ? args : undefined);
      return;
    }
    if (command.name === "/models") {
      void openModelsModal(args !== "" ? args : undefined);
      return;
    }
    void state.executeCommand(command.name.slice(1), args).then((result) => {
      if (result === "quit") {
        onQuit();
      }
    });
  };

  // Latest-handler ref + flushSync: global key events must commit
  // React state synchronously, or modal transitions lag a frame behind
  // (and are dropped entirely by the test renderer).
  const keyHandlerRef = useRef<(key: KeyEvent) => void>(() => undefined);
  keyHandlerRef.current = (key) => {
    if (key.ctrl && key.name === "c") {
      onQuit();
      return;
    }
    if (modal !== null) {
      if (key.name === "escape") {
        key.preventDefault();
        key.stopPropagation();
        setModalError(null);
        if (modal === "edit-model") {
          setModal("models");
        } else {
          setModal(null);
        }
        return;
      }
      if (key.ctrl && key.name === "s") {
        key.preventDefault();
        saveCurrentModal();
        return;
      }
      if (key.name === "tab") {
        key.preventDefault();
        key.stopPropagation();
        const dir = key.shift ? -1 : 1;
        if (modal === "settings") {
          cycleSettingsFocus(dir);
        } else if (modal === "edit-model") {
          cycleEditFocus(dir);
        }
        return;
      }
      if (modal === "settings") {
        if (settingsFocus === "model" && ((key.name === "up" || key.name === "arrowup") || (key.name === "down" || key.name === "arrowdown"))) {
          key.preventDefault();
          setDraftRouterIdx((current) => {
            if (modelOptions.length === 0) return 0;
            return (key.name === "down" || key.name === "arrowdown")
              ? (current + 1) % modelOptions.length
              : (current - 1 + modelOptions.length) % modelOptions.length;
          });
        } else if (settingsFocus === "effort" && ((key.name === "left" || key.name === "arrowleft") || (key.name === "right" || key.name === "arrowright"))) {
          key.preventDefault();
          setDraftEffortIdx((current) =>
            cycleEffort(current, (key.name === "right" || key.name === "arrowright") ? 1 : -1),
          );
        } else if ((key.name === "return" || key.name === "enter")) {
          key.preventDefault();
          if (settingsFocus === "save") {
            void saveSettingsModal();
          } else if (settingsFocus === "cancel") {
            setModal(null);
          }
        }
        return;
      }
      if (modal === "models") {
        const models = state.modelsCache?.models ?? [];
        if ((key.name === "down" || key.name === "arrowdown")) {
          key.preventDefault();
          setModelIdx((current) =>
            models.length === 0 ? 0 : (current + 1) % models.length,
          );
        } else if ((key.name === "up" || key.name === "arrowup")) {
          key.preventDefault();
          setModelIdx((current) =>
            models.length === 0
              ? 0
              : (current - 1 + models.length) % models.length,
          );
        } else if ((key.name === "return" || key.name === "enter")) {
          key.preventDefault();
          const entry = models[modelIdx];
          if (entry !== undefined) {
            openEditModal(entry);
          }
        }
        return;
      }
      // edit-model
      if ((key.name === "left" || key.name === "arrowleft") || (key.name === "right" || key.name === "arrowright")) {
        if (editFocus === "effort") {
          key.preventDefault();
          setEditEffortIdx((current) =>
            cycleEffort(current, (key.name === "right" || key.name === "arrowright") ? 1 : -1),
          );
        }
        return;
      }
      if ((key.name === "return" || key.name === "enter")) {
        key.preventDefault();
        if (editFocus === "save") {
          void saveEditModal();
        } else if (editFocus === "cancel") {
          setModal("models");
        }
      }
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
    } else if ((key.name === "down" || key.name === "arrowdown")) {
      key.preventDefault();
      key.stopPropagation();
      setSelected((current) =>
        filtered.length === 0 ? 0 : (current + 1) % filtered.length,
      );
    } else if ((key.name === "up" || key.name === "arrowup")) {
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
  };
  useKeyboard((key) => {
    flushSync(() => {
      keyHandlerRef.current(key);
    });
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
  const modalModels = state.modelsCache?.models ?? [];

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
          {modal !== null ? (
            <box
              style={{
                flexGrow: 1,
                alignItems: "center",
                justifyContent: "center",
                minHeight: 0,
              }}
            >
              <box
                style={{
                  border: true,
                  borderStyle: "rounded",
                  borderColor: "#444c56",
                  padding: 1,
                  width: Math.min(64, Math.max(28, width - 48)),
                  flexDirection: "column",
                  flexShrink: 0,
                }}
              >
                {modalError !== null ? <text fg="#ff7b72">{modalError}</text> : null}
                {modal === "settings" ? (
                  <>
                    <text fg="#d0d7de">
                      <b>Model settings</b>
                    </text>
                    <text fg="#80868b">Router model</text>
                    {modelOptions.length === 0 ? (
                      <text fg="#666">No reachable models configured</text>
                    ) : (
                      modelOptions
                        .slice(0, 10)
                        .map((id, index) => (
                          <text
                            key={id}
                            fg={
                              settingsFocus === "model" && index === draftRouterIdx
                                ? "#79c0ff"
                                : "#d0d7de"
                            }
                          >
                            {`${index === draftRouterIdx ? "▸ " : "  "}${id}${
                              id === state.settings?.routerModel ? " (current)" : ""
                            }`}
                          </text>
                        ))
                    )}
                    <text fg={settingsFocus === "effort" ? "#79c0ff" : "#a8adb5"}>
                      {`Default effort: ${EFFORT_CHOICES[draftEffortIdx] || "—"}`}
                    </text>
                    <text fg={settingsFocus === "save" ? "#79c0ff" : "#d0d7de"}>
                      {`${settingsFocus === "save" ? "▸ " : "  "}Save`}
                    </text>
                    <text fg={settingsFocus === "cancel" ? "#79c0ff" : "#666"}>
                      {`${settingsFocus === "cancel" ? "▸ " : "  "}Cancel`}
                    </text>
                    <text fg="#666">
                      tab field · ↑↓ model · ←→ effort · enter confirm · ctrl+s save · esc close
                    </text>
                  </>
                ) : modal === "models" ? (
                  <>
                    <text fg="#d0d7de">
                      <b>Models</b>
                    </text>
                    {modalModels.length === 0 ? (
                      <text fg="#666">No registry entries yet — /tag &lt;modelId&gt; &lt;tag&gt; creates one.</text>
                    ) : (
                      modalModels.map((model, index) => (
                        <text
                          key={model.id}
                          fg={index === modelIdx ? "#79c0ff" : "#d0d7de"}
                        >
                          {`${index === modelIdx ? "▸ " : "  "}${model.id}${
                            model.tags?.length ? ` [${model.tags.join(", ")}]` : ""
                          }${model.effort ? ` effort=${model.effort}` : ""}`}
                        </text>
                      ))
                    )}
                    <text fg="#666">↑↓ select · enter edit · esc close</text>
                  </>
                ) : (
                  <>
                    <text fg="#d0d7de">
                      <b>{`Edit model — ${editingId}`}</b>
                    </text>
                    <text fg="#80868b">Tags (comma separated)</text>
                    <input
                      focused={editFocus === "tags"}
                      placeholder="fast, coding"
                      value={tagsText}
                      onInput={setTagsText}
                    />
                    <text fg={editFocus === "effort" ? "#79c0ff" : "#a8adb5"}>
                      {`Effort: ${EFFORT_CHOICES[editEffortIdx] || "—"} (←/→)`}
                    </text>
                    {Object.keys(scoreDrafts).map((key) => (
                      <box key={key} style={{ flexDirection: "row" }}>
                        <text fg="#80868b">{`${key}: `}</text>
                        <input
                          focused={editFocus === `score:${key}`}
                          value={scoreDrafts[key] ?? ""}
                          onInput={(value) =>
                            setScoreDrafts((drafts) => ({ ...drafts, [key]: value }))
                          }
                        />
                      </box>
                    ))}
                    <text fg="#80868b">New score</text>
                    <box style={{ flexDirection: "row" }}>
                      <input
                        focused={editFocus === "addName"}
                        placeholder="benchmark"
                        value={newBenchName}
                        onInput={setNewBenchName}
                      />
                      <input
                        focused={editFocus === "addValue"}
                        placeholder="value"
                        value={newBenchValue}
                        onInput={setNewBenchValue}
                      />
                    </box>
                    <text fg={editFocus === "save" ? "#79c0ff" : "#d0d7de"}>
                      {`${editFocus === "save" ? "▸ " : "  "}Save`}
                    </text>
                    <text fg={editFocus === "cancel" ? "#79c0ff" : "#666"}>
                      {`${editFocus === "cancel" ? "▸ " : "  "}Cancel`}
                    </text>
                    <text fg="#666">
                      tab field · ←→ effort · clearing a score removes it · ctrl+s save · esc back
                    </text>
                  </>
                )}
              </box>
            </box>
          ) : (
            <>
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
            </>
          )}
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
          <text fg="#666">{`router: ${state.settings?.routerModel ?? "not set"}`}</text>
          <text fg="#666">{`effort: ${state.settings?.defaultEffort ?? "—"}`}</text>
          <text fg="#666">{`harnesses: ${Object.keys(state.settings?.acpHarnesses ?? {}).length}`}</text>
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
