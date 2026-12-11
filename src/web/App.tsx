/** @jsxImportSource react */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SessionEventSubscription,
  SubscribeEventsOptions,
} from "../client/index.ts";
import type {
  AnonSettings,
  CancelSessionResponse,
  ChannelsConfigWire,
  ChannelsStatusWire,
  CreateSessionRequest,
  CreateSessionResponse,
  GetSessionStateResponse,
  ListSessionsResponse,
  ModelEntry,
  ProtocolEvent,
  ReasoningEffort,
  SendMessageRequest,
  SendMessageResponse,
} from "../protocol/index.ts";
import { WebUiState, formatElapsed } from "./view.ts";

/**
 * The subset of {@link SessionClient} the WebUI consumes (0013: the web
 * zone reaches the service only through the client). Structural so tests
 * can supply a fake without a DOM or a running server.
 */
export interface WebUiClient {
  listSessions(): Promise<ListSessionsResponse>;
  createSession(request?: CreateSessionRequest): Promise<CreateSessionResponse>;
  subscribeEvents(
    sessionId: string,
    onEvent: (event: ProtocolEvent) => void,
    options?: SubscribeEventsOptions,
  ): SessionEventSubscription;
  getSessionState(sessionId: string): Promise<GetSessionStateResponse>;
  sendMessage(
    sessionId: string,
    request: SendMessageRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SendMessageResponse>;
  cancelSession(sessionId: string): Promise<CancelSessionResponse>;
  getSettings(): Promise<{ settings: AnonSettings; path: string }>;
  saveSettings(settings: AnonSettings): Promise<{ settings: AnonSettings }>;
  listModels(): Promise<{
    models: readonly ModelEntry[];
    reachableModelIds: readonly string[];
    path: string;
  }>;
  upsertModel(entry: ModelEntry): Promise<ModelEntry>;
  deleteModel(id: string): Promise<{ deleted: boolean }>;
  getChannels(): Promise<{ status: ChannelsStatusWire; path: string }>;
  saveChannels(config: ChannelsConfigWire): Promise<{ status: ChannelsStatusWire }>;
}

type View = "home" | "chat" | "models" | "routing" | "channels";

const NAV_ITEMS: readonly { view: View; label: string }[] = [
  { view: "home", label: "Home" },
  { view: "chat", label: "Chat" },
  { view: "models", label: "Models" },
  { view: "routing", label: "Routing" },
  { view: "channels", label: "Channels" },
];

const EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseListInput(text: string): string[] {
  return text.split(/[\s,]+/).filter((part) => part.length > 0);
}

interface AdminData {
  settings: AnonSettings | undefined;
  settingsPath: string | undefined;
  models: readonly ModelEntry[];
  reachableModelIds: readonly string[];
  modelsPath: string | undefined;
  channels: ChannelsStatusWire | undefined;
  channelsPath: string | undefined;
  error: string | undefined;
}

const emptyAdmin: AdminData = {
  settings: undefined,
  settingsPath: undefined,
  models: [],
  reachableModelIds: [],
  modelsPath: undefined,
  channels: undefined,
  channelsPath: undefined,
  error: undefined,
};

/**
 * Multi-page WebUI over the Session API: a home dashboard that routes
 * to Chat (sessions/transcript/workers), Models (Router + registry
 * parameters), Routing (live model-selection diagram), and Channels
 * (Telegram/Lark credentials, write-only secrets). All pages are
 * driven by the DOM-free {@link WebUiState} plus admin reads; visual
 * design is liquid-glass over an aurora backdrop (see `styles.css`).
 */
export function WebUiApp(props: { client: WebUiClient }) {
  const { client } = props;
  const stateRef = useRef<WebUiState | null>(null);
  if (stateRef.current === null) {
    stateRef.current = new WebUiState();
  }
  const state = stateRef.current;
  const unsubscribeRef = useRef<(() => Promise<void>) | undefined>(undefined);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const [, setVersion] = useState(0);
  const [view, setView] = useState<View>("home");
  const [sessionTitle, setSessionTitle] = useState("");
  const [message, setMessage] = useState("");
  const [admin, setAdmin] = useState<AdminData>(emptyAdmin);

  const bump = useCallback((): void => {
    setVersion((version) => version + 1);
  }, []);

  const loadAdmin = useCallback(async (): Promise<void> => {
    const next: AdminData = { ...emptyAdmin };
    try {
      const settings = await client.getSettings();
      next.settings = settings.settings;
      next.settingsPath = settings.path;
    } catch (error) {
      next.error = `settings: ${errorMessage(error)}`;
    }
    try {
      const models = await client.listModels();
      next.models = models.models;
      next.reachableModelIds = models.reachableModelIds;
      next.modelsPath = models.path;
    } catch (error) {
      next.error = `models: ${errorMessage(error)}`;
    }
    try {
      const channels = await client.getChannels();
      next.channels = channels.status;
      next.channelsPath = channels.path;
    } catch (error) {
      next.error = `channels: ${errorMessage(error)}`;
    }
    setAdmin(next);
  }, [client]);

  const refreshSessions = useCallback(async (): Promise<void> => {
    const response = await client.listSessions();
    state.setSessions(response.sessions);
    bump();
  }, [client, state, bump]);

  const selectSession = useCallback(
    async (sessionId: string): Promise<void> => {
      if (unsubscribeRef.current !== undefined) {
        await unsubscribeRef.current();
        unsubscribeRef.current = undefined;
      }
      state.selectSession(sessionId);
      state.setStatus("live");
      const subscription = client.subscribeEvents(
        sessionId,
        (event) => {
          state.applyEvent(event);
          bump();
        },
        { replay: true },
      );
      unsubscribeRef.current = subscription.unsubscribe;
      bump();
      try {
        const sessionState = await client.getSessionState(sessionId);
        state.busy = sessionState.busy;
        bump();
      } catch {
        // The live subscription above is the source of truth; ignore.
      }
    },
    [client, state, bump],
  );

  const createSession = useCallback(async (): Promise<void> => {
    const title = sessionTitle.trim();
    const created = await client.createSession(title.length > 0 ? { title } : {});
    setSessionTitle("");
    await refreshSessions();
    await selectSession(created.session.id);
  }, [client, sessionTitle, refreshSessions, selectSession]);

  const sendMessage = useCallback(async (): Promise<void> => {
    const sessionId = state.selectedSessionId;
    const text = message.trim();
    if (sessionId === undefined || text.length === 0 || state.busy) {
      return;
    }
    setMessage("");
    state.noteUserText(text);
    bump();
    try {
      await client.sendMessage(sessionId, { content: text });
      // assistant.completed normally arrives over the socket first; give
      // it a brief chance to land before declaring the run incomplete.
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (state.busy) {
        state.endedWithoutCompletion();
      }
    } catch (error) {
      state.busy = false;
      state.addSystemLine(`[error] ${errorMessage(error)}`);
    }
    bump();
  }, [client, message, state, bump]);

  // Initial load: sessions (first one followed) plus admin snapshots.
  useEffect(() => {
    void (async (): Promise<void> => {
      try {
        await refreshSessions();
        const first = state.sessions[0];
        if (first !== undefined) {
          await selectSession(first.id);
        } else {
          state.setStatus("no sessions — create one");
          bump();
        }
      } catch (error) {
        state.setStatus(`failed to start: ${errorMessage(error)}`);
        bump();
      }
      await loadAdmin();
    })();
  }, [refreshSessions, selectSession, loadAdmin, state, bump]);

  // Worker elapsed times tick once a second (former renderDynamic loop).
  useEffect(() => {
    const timer = setInterval(() => {
      bump();
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [bump]);

  // Drop the live subscription on unmount.
  useEffect(() => {
    return () => {
      void unsubscribeRef.current?.();
    };
  }, []);

  // Auto-scroll the transcript to the bottom after every render.
  useEffect(() => {
    const element = transcriptRef.current;
    if (element !== null) {
      element.scrollTop = element.scrollHeight;
    }
  });

  const settings = admin.settings;
  const effectiveEffort = (modelId: string): string => {
    const perModel = settings?.modelEfforts?.[modelId];
    if (perModel !== undefined) {
      return `${perModel} (settings)`;
    }
    const entry = admin.models.find((m) => m.id === modelId);
    if (entry?.effort !== undefined) {
      return `${entry.effort} (registry)`;
    }
    return settings?.defaultEffort !== undefined
      ? `${settings.defaultEffort} (default)`
      : "—";
  };

  return (
    <div className="relative flex h-screen overflow-hidden bg-neutral-950 text-sm text-neutral-100">
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        <div
          className="aurora-blob absolute -top-40 -left-32 h-105 w-105 rounded-full opacity-60 blur-3xl"
          style={{
            background:
              "radial-gradient(circle at 30% 30%, rgba(56,189,248,0.55), rgba(56,189,248,0) 70%)",
          }}
        />
        <div
          className="aurora-blob absolute top-1/3 -right-32 h-130 w-130 rounded-full opacity-50 blur-3xl [animation-delay:-8s]"
          style={{
            background:
              "radial-gradient(circle at 60% 40%, rgba(167,139,250,0.5), rgba(167,139,250,0) 70%)",
          }}
        />
        <div
          className="aurora-blob absolute -bottom-48 left-1/3 h-110 w-110 rounded-full opacity-40 blur-3xl [animation-delay:-16s]"
          style={{
            background:
              "radial-gradient(circle at 50% 50%, rgba(45,212,191,0.45), rgba(45,212,191,0) 70%)",
          }}
        />
      </div>
      <nav className="glass-panel relative z-10 m-3 mr-0 flex w-44 shrink-0 flex-col gap-1.5 rounded-3xl p-3">
        <div className="mb-1 px-2">
          <div className="text-base font-semibold tracking-wide text-white">anon</div>
          <div className="text-[11px] text-neutral-400">super-agent console</div>
        </div>
        {NAV_ITEMS.map((item) => {
          const active = view === item.view;
          return (
            <button
              key={item.view}
              type="button"
              onClick={() => {
                setView(item.view);
              }}
              className={
                active
                  ? "glass-chip rounded-full bg-white/20 px-3 py-1.5 text-left font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.35)]"
                  : "glass-chip rounded-full px-3 py-1.5 text-left text-neutral-200 hover:bg-white/10"
              }
            >
              {item.label}
            </button>
          );
        })}
        <div className="mt-auto px-2 text-[11px] leading-relaxed text-neutral-400">
          <div>
            router:{" "}
            <span className="text-neutral-200">{settings?.routerModel ?? "—"}</span>
          </div>
          <div>
            chat:{" "}
            <span className="text-neutral-200">{state.busy ? "running" : state.status}</span>
          </div>
          <div>
            sessions: <span className="text-neutral-200">{state.sessions.length}</span>
          </div>
        </div>
      </nav>

      {view === "home" && (
        <main className="relative z-10 min-w-0 flex-1 overflow-y-auto p-6">
          <h1 className="mb-1 text-2xl font-semibold text-white">Welcome to anon</h1>
          <p className="mb-5 max-w-xl text-neutral-300">
            Choose where to go: chat with the Router, tune models, watch live
            routing decisions, or configure chat channels.
          </p>
          {admin.error !== undefined && (
            <div className="glass-panel mb-4 rounded-2xl p-3 text-rose-200">
              {admin.error}
            </div>
          )}
          <div className="grid max-w-3xl grid-cols-2 gap-4">
            <HomeCard
              title="Chat"
              blurb="Talk to the Router; watch Workers run beside the transcript."
              detail={`${state.sessions.length} sessions · ${state.busy ? "running" : state.status}`}
              onOpen={() => {
                setView("chat");
              }}
            />
            <HomeCard
              title="Models"
              blurb="Router model, reasoning effort, tags and registry parameters."
              detail={`router: ${settings?.routerModel ?? "—"} · ${admin.reachableModelIds.length} reachable`}
              onOpen={() => {
                setView("models");
              }}
            />
            <HomeCard
              title="Routing"
              blurb="Live diagram of how the current model picks Workers."
              detail={`${state.selections.length} recent selections · ${state.workers.size} workers`}
              onOpen={() => {
                setView("routing");
              }}
            />
            <HomeCard
              title="Channels"
              blurb="Telegram and Lark credentials and allowlists."
              detail={
                admin.channels === undefined
                  ? "loading…"
                  : `telegram ${admin.channels.telegram.configured ? "on" : "off"} · lark ${admin.channels.lark.configured ? "on" : "off"}`
              }
              onOpen={() => {
                setView("channels");
              }}
            />
          </div>
          <div className="glass-panel mt-5 max-w-3xl rounded-3xl p-4 text-xs leading-relaxed text-neutral-300">
            <div className="mb-1 font-semibold text-neutral-100">Current wiring</div>
            <div>Router model: {settings?.routerModel ?? "— (set in Models)"}</div>
            <div>Default effort: {settings?.defaultEffort ?? "—"}</div>
            <div>
              ACP harnesses:{" "}
              {Object.keys(settings?.acpHarnesses ?? {}).join(", ") || "(none)"}
            </div>
            <div>Settings: {admin.settingsPath ?? "…"}</div>
            <div>Registry: {admin.modelsPath ?? "…"}</div>
          </div>
        </main>
      )}

      {view === "chat" && (
        <ChatView
          state={state}
          transcriptRef={transcriptRef}
          sessionTitle={sessionTitle}
          onSessionTitleChange={setSessionTitle}
          message={message}
          onMessageChange={setMessage}
          onCreateSession={() => {
            void createSession().catch((error: unknown) => {
              state.addSystemLine(`[error] ${errorMessage(error)}`);
              bump();
            });
          }}
          onSelectSession={(sessionId) => {
            void selectSession(sessionId);
          }}
          onSend={() => {
            void sendMessage();
          }}
          onCancel={() => {
            const sessionId = state.selectedSessionId;
            if (sessionId !== undefined) {
              void client.cancelSession(sessionId).catch(() => undefined);
            }
          }}
        />
      )}

      {view === "models" && (
        <main className="relative z-10 min-w-0 flex-1 overflow-y-auto p-6">
          <div className="mb-4 flex items-center justify-between">
            <h1 className="text-xl font-semibold text-white">Models &amp; parameters</h1>
            <button
              type="button"
              className="glass-chip rounded-full px-3 py-1 text-xs text-neutral-200"
              onClick={() => {
                void loadAdmin();
              }}
            >
              Reload
            </button>
          </div>
          {admin.error !== undefined && (
            <div className="glass-panel mb-4 rounded-2xl p-3 text-rose-200">{admin.error}</div>
          )}
          <ModelsPage
            admin={admin}
            effectiveEffort={effectiveEffort}
            onSaveSettings={async (next) => {
              await client.saveSettings(next);
              await loadAdmin();
            }}
            onUpsertModel={async (entry) => {
              await client.upsertModel(entry);
              await loadAdmin();
            }}
            onDeleteModel={async (id) => {
              await client.deleteModel(id);
              await loadAdmin();
            }}
          />
        </main>
      )}

      {view === "routing" && (
        <main className="relative z-10 min-w-0 flex-1 overflow-y-auto p-6">
          <h1 className="mb-1 text-xl font-semibold text-white">How routing works now</h1>
          <p className="mb-4 max-w-2xl text-neutral-400">
            The Router runs on one model and delegates subtasks through the
            model selector (score-ranked registry) to native Workers or
            named ACP harnesses. Picks stream live from the selected chat
            session.
          </p>
          <RoutingDiagram
            state={state}
            routerModel={settings?.routerModel}
            reachableCount={admin.reachableModelIds.length}
            harnessNames={Object.keys(settings?.acpHarnesses ?? {})}
          />
          <div className="mt-5 max-w-3xl">
            <h2 className="mb-2 text-sm font-semibold text-neutral-100">
              Recent model selections
            </h2>
            {state.selections.length === 0 ? (
              <div className="glass-panel rounded-3xl p-4 text-neutral-400">
                No selections yet — send a message in Chat and ask for parallel
                subtasks; picks appear here in real time.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {[...state.selections].reverse().map((selection, index) => (
                  <SelectionCard key={index} selection={selection} />
                ))}
              </div>
            )}
          </div>
        </main>
      )}

      {view === "channels" && (
        <main className="relative z-10 min-w-0 flex-1 overflow-y-auto p-6">
          <h1 className="mb-1 text-xl font-semibold text-white">Channels</h1>
          <p className="mb-4 max-w-2xl text-neutral-400">
            Credentials are write-only: the server never sends saved secrets
            back. Leave a secret blank to keep the saved one. Changes apply
            when <code className="text-neutral-200">anon channels</code> next
            starts.
          </p>
          {admin.error !== undefined && (
            <div className="glass-panel mb-4 rounded-2xl p-3 text-rose-200">{admin.error}</div>
          )}
          <ChannelsPage
            status={admin.channels}
            path={admin.channelsPath}
            onSave={async (config) => {
              await client.saveChannels(config);
              await loadAdmin();
            }}
          />
        </main>
      )}
    </div>
  );
}

function HomeCard(props: {
  title: string;
  blurb: string;
  detail: string;
  onOpen(): void;
}) {
  return (
    <button
      type="button"
      onClick={props.onOpen}
      className="glass-panel rounded-3xl p-5 text-left transition hover:bg-white/10"
    >
      <div className="mb-1 text-base font-semibold text-white">{props.title}</div>
      <div className="mb-2 text-neutral-300">{props.blurb}</div>
      <div className="text-xs text-neutral-500">{props.detail}</div>
      <div className="mt-3 text-xs font-medium text-sky-300">Open →</div>
    </button>
  );
}

function ChatView(props: {
  state: WebUiState;
  transcriptRef: React.RefObject<HTMLDivElement | null>;
  sessionTitle: string;
  onSessionTitleChange(text: string): void;
  message: string;
  onMessageChange(text: string): void;
  onCreateSession(): void;
  onSelectSession(sessionId: string): void;
  onSend(): void;
  onCancel(): void;
}) {
  const { state } = props;
  const workerLines = state.workerLines(Date.now());
  const sendDisabled = state.busy || state.selectedSessionId === undefined;
  return (
    <>
      <aside className="glass-panel relative z-10 m-3 ml-3 flex w-60 shrink-0 flex-col overflow-y-auto rounded-3xl p-4">
        <h2 className="mb-3 text-[11px] font-semibold tracking-[0.18em] text-neutral-400 uppercase">
          Sessions
        </h2>
        <div id="sessions" className="mb-3 flex flex-col gap-1.5">
          {state.sessions.map((session) => {
            const selected = session.id === state.selectedSessionId;
            return (
              <button
                key={session.id}
                type="button"
                className={
                  selected
                    ? "glass-chip rounded-full bg-white/20 px-3 py-1.5 text-left text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.35)]"
                    : "glass-chip rounded-full px-3 py-1.5 text-left text-neutral-200 hover:bg-white/10"
                }
                onClick={() => {
                  props.onSelectSession(session.id);
                }}
              >
                {selected ? `▸ ${session.title ?? "Session"}` : (session.title ?? "Session")}
              </button>
            );
          })}
        </div>
        <input
          id="session-title"
          className="glass-input mb-2 rounded-full px-3 py-1.5 text-neutral-100 placeholder:text-neutral-500"
          placeholder="New session title (optional)"
          value={props.sessionTitle}
          onChange={(event) => {
            props.onSessionTitleChange(event.target.value);
          }}
        />
        <button
          id="new-session-btn"
          type="button"
          className="glass-chip rounded-full px-3 py-1.5 font-medium text-neutral-50"
          onClick={props.onCreateSession}
        >
          New session
        </button>
      </aside>
      <main className="relative z-10 flex min-w-0 flex-1 flex-col gap-3 p-3 pl-0">
        <div className="flex items-center justify-between px-1">
          <h2 id="session-heading" className="text-sm font-semibold text-neutral-200">
            {state.selectedSessionId
              ? `Session ${state.selectedSessionId.slice(0, 8)}`
              : "No session"}
          </h2>
          <div
            id="status-line"
            className="glass-chip rounded-full px-3 py-0.5 text-xs text-neutral-300"
          >
            {state.busy ? "running" : state.status}
          </div>
        </div>
        <pre
          id="workers"
          className="glass-panel min-h-[3em] overflow-y-auto rounded-3xl p-3 text-xs leading-relaxed whitespace-pre-wrap text-neutral-300"
        >
          {workerLines.length > 0 ? workerLines.join("\n") : "(no workers)"}
        </pre>
        <div
          id="transcript"
          ref={props.transcriptRef}
          className="flex flex-1 flex-col gap-2 overflow-y-auto px-1 py-1"
        >
          {state.transcript.length === 0 ? (
            <div className="text-neutral-500">No messages yet — say hi.</div>
          ) : (
            state.transcript.map((line, index) => {
              if (line.kind === "user") {
                return (
                  <div
                    key={index}
                    className="ml-auto max-w-[85%] rounded-3xl rounded-br-lg border border-sky-200/30 bg-sky-400/20 px-4 py-2.5 whitespace-pre-wrap text-sky-50 shadow-[inset_0_1px_0_rgba(255,255,255,0.25)] backdrop-blur-md"
                  >
                    {line.text}
                  </div>
                );
              }
              if (line.kind === "system") {
                return (
                  <div
                    key={index}
                    className="mx-auto w-fit max-w-full rounded-full border border-white/10 bg-white/5 px-3 py-1 text-xs whitespace-pre-wrap text-amber-200/80 backdrop-blur"
                  >
                    {`# ${line.text}`}
                  </div>
                );
              }
              return (
                <div
                  key={index}
                  className="max-w-[92%] rounded-3xl rounded-bl-lg border border-white/10 bg-white/[0.07] px-4 py-2.5 whitespace-pre-wrap text-neutral-50 shadow-[inset_0_1px_0_rgba(255,255,255,0.15)] backdrop-blur-md"
                >
                  {line.text}
                </div>
              );
            })
          )}
        </div>
        <div className="glass-panel flex items-end gap-2 rounded-[28px] p-2 pl-4">
          <textarea
            id="message-input"
            className="min-w-0 flex-1 resize-none bg-transparent px-1 py-1.5 text-neutral-100 placeholder:text-neutral-500 focus:outline-none"
            placeholder="Message the Router…"
            rows={2}
            value={props.message}
            onChange={(event) => {
              props.onMessageChange(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                props.onSend();
              }
            }}
          />
          <button
            id="send-btn"
            type="button"
            className="glass-chip shrink-0 rounded-full bg-sky-400/30 px-4 py-1.5 font-medium text-white disabled:cursor-default disabled:opacity-40"
            disabled={sendDisabled}
            onClick={props.onSend}
          >
            Send
          </button>
          <button
            id="cancel-btn"
            type="button"
            className="glass-chip shrink-0 rounded-full px-3 py-1.5 text-neutral-200"
            onClick={props.onCancel}
          >
            Cancel run
          </button>
        </div>
      </main>
    </>
  );
}

function FlowArrow(props: { active: boolean; label: string }) {
  return (
    <div className="flex shrink-0 flex-col items-center gap-1 px-1">
      <div className={`flow-line ${props.active ? "flow-line-active" : ""}`} />
      <div className="text-[10px] whitespace-nowrap text-neutral-500">{props.label}</div>
    </div>
  );
}

function DiagramNode(props: { title: string; lines: readonly string[]; highlight?: boolean }) {
  return (
    <div
      className={`glass-panel min-w-36 rounded-3xl p-4 ${
        props.highlight ? "ring-1 ring-sky-300/50" : ""
      }`}
    >
      <div className="mb-1 text-sm font-semibold text-white">{props.title}</div>
      {props.lines.map((line, index) => (
        <div key={index} className="truncate text-xs text-neutral-300">
          {line}
        </div>
      ))}
    </div>
  );
}

function RoutingDiagram(props: {
  state: WebUiState;
  routerModel: string | undefined;
  reachableCount: number;
  harnessNames: readonly string[];
}) {
  const { state } = props;
  const workers = [...state.workers.values()];
  const running = state.busy;
  return (
    <div className="max-w-4xl">
      <div className="flex flex-wrap items-start gap-1">
        <DiagramNode title="You" lines={["chat · telegram · lark"]} />
        <FlowArrow active={running} label="message" />
        <DiagramNode
          title="Router"
          lines={[props.routerModel ?? "no router model set"]}
          highlight={running}
        />
        <FlowArrow active={running} label="rank + dispatch" />
        <DiagramNode
          title="Model selector"
          lines={[
            `${props.reachableCount} reachable models`,
            "score = benchmarks − cost/latency",
          ]}
        />
        <FlowArrow active={workers.some((w) => w.state === "running")} label="subtasks" />
        <DiagramNode
          title="Workers"
          lines={
            workers.length === 0
              ? ["(none yet this session)"]
              : workers.slice(0, 4).map(
                  (w) =>
                    `${w.harness ? `acp/${w.harness}` : w.kind} · ${w.modelId ?? "—"} · ${w.state}`,
                )
          }
          highlight={workers.some((w) => w.state === "running")}
        />
      </div>
      <div className="mt-3 flex flex-wrap gap-2 text-xs text-neutral-300">
        <span className="glass-chip rounded-full px-3 py-1">
          native workers: registry models
        </span>
        {props.harnessNames.length === 0 ? (
          <span className="glass-chip rounded-full px-3 py-1">acp harnesses: (none configured)</span>
        ) : (
          props.harnessNames.map((name) => (
            <span key={name} className="glass-chip rounded-full px-3 py-1">
              acp/{name}
            </span>
          ))
        )}
        <span className="glass-chip rounded-full px-3 py-1">
          session: {state.selectedSessionId?.slice(0, 8) ?? "(pick one in Chat)"}
        </span>
        <span className="glass-chip rounded-full px-3 py-1">
          {running ? "● running" : state.status}
        </span>
      </div>
    </div>
  );
}

function SelectionCard(props: {
  selection: WebUiState["selections"][number];
}) {
  const { selection } = props;
  const maxScore = Math.max(
    0.0001,
    ...selection.ranking.map((entry) => entry.score ?? 0),
  );
  return (
    <div className="glass-panel rounded-3xl p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <span className="glass-chip rounded-full px-2.5 py-0.5 font-medium text-sky-100">
          {selection.taskType}
        </span>
        <span className="text-neutral-400">→ pick</span>
        <span className="font-semibold text-white">{selection.pick ?? "—"}</span>
        <span className="text-neutral-500">
          {formatElapsed(Date.now() - selection.atMs)} ago
        </span>
      </div>
      <div className="flex flex-col gap-1">
        {selection.ranking.slice(0, 5).map((entry) => {
          const picked = entry.modelId === selection.pick;
          return (
            <div key={entry.modelId} className="flex items-center gap-2 text-xs">
              <span className="w-6 text-neutral-500">#{entry.rank}</span>
              <span className={`w-44 truncate ${picked ? "font-semibold text-white" : "text-neutral-300"}`}>
                {entry.modelId}
              </span>
              <span className="h-1.5 w-32 overflow-hidden rounded-full bg-white/10">
                <span
                  className="block h-full rounded-full bg-sky-300/80"
                  style={{ width: `${Math.max(2, ((entry.score ?? 0) / maxScore) * 100)}%` }}
                />
              </span>
              <span className="text-neutral-400">
                {entry.score !== undefined ? entry.score.toFixed(3) : "—"}
              </span>
            </div>
          );
        })}
      </div>
      {selection.reasons.length > 0 && (
        <div className="mt-2 text-xs text-neutral-400">{selection.reasons.join("; ")}</div>
      )}
    </div>
  );
}

function numOrUndefined(text: string): number | undefined {
  const trimmed = text.trim();
  if (trimmed === "") {
    return undefined;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

function ModelsPage(props: {
  admin: AdminData;
  effectiveEffort(modelId: string): string;
  onSaveSettings(next: AnonSettings): Promise<void>;
  onUpsertModel(entry: ModelEntry): Promise<void>;
  onDeleteModel(id: string): Promise<void>;
}) {
  const { admin } = props;
  const settings = admin.settings;
  const [routerModel, setRouterModel] = useState("");
  const [defaultEffort, setDefaultEffort] = useState("");
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const hydratedFor = useRef<string | undefined>(undefined);

  // Hydrate the router form once per loaded settings snapshot.
  const snapshotKey = `${settings?.routerModel ?? ""}|${settings?.defaultEffort ?? ""}`;
  if (hydratedFor.current !== snapshotKey) {
    hydratedFor.current = snapshotKey;
    setRouterModel(settings?.routerModel ?? "");
    setDefaultEffort(settings?.defaultEffort ?? "");
  }

  const run = async (action: () => Promise<void>, done: string): Promise<void> => {
    setBusy(true);
    setNotice(undefined);
    try {
      await action();
      setNotice(done);
    } catch (error) {
      setNotice(`Failed: ${errorMessage(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const modelIds = [
    ...new Set([
      ...admin.reachableModelIds,
      ...admin.models.map((m) => m.id),
      ...(settings?.routerModel !== undefined ? [settings.routerModel] : []),
    ]),
  ].sort();

  return (
    <div className="max-w-4xl">
      {notice !== undefined && (
        <div className="glass-panel mb-4 rounded-2xl p-3 text-neutral-100">{notice}</div>
      )}
      <section className="glass-panel mb-4 rounded-3xl p-5">
        <h2 className="mb-3 text-sm font-semibold text-white">Router</h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs text-neutral-400">
            Router model
            <select
              className="glass-input mt-1 block rounded-full px-3 py-1.5 text-neutral-100 [&>option]:text-neutral-900"
              value={routerModel}
              onChange={(event) => {
                setRouterModel(event.target.value);
              }}
            >
              <option value="">(unset)</option>
              {modelIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-neutral-400">
            Default effort
            <select
              className="glass-input mt-1 block rounded-full px-3 py-1.5 text-neutral-100 [&>option]:text-neutral-900"
              value={defaultEffort}
              onChange={(event) => {
                setDefaultEffort(event.target.value);
              }}
            >
              <option value="">(unset)</option>
              {EFFORTS.map((effort) => (
                <option key={effort} value={effort}>
                  {effort}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={busy || settings === undefined}
            className="glass-chip rounded-full bg-sky-400/30 px-4 py-1.5 font-medium text-white disabled:opacity-40"
            onClick={() => {
              if (settings === undefined) {
                return;
              }
              const next: AnonSettings = { ...settings };
              if (routerModel.trim() === "") {
                delete next.routerModel;
              } else {
                next.routerModel = routerModel.trim();
              }
              if (defaultEffort === "") {
                delete next.defaultEffort;
              } else {
                next.defaultEffort = defaultEffort as ReasoningEffort;
              }
              void run(() => props.onSaveSettings(next), "Router settings saved — applies to the next run.");
            }}
          >
            Save router settings
          </button>
        </div>
        <div className="mt-2 text-xs text-neutral-500">
          Settings file: {admin.settingsPath ?? "…"} · Effort precedence:
          per-model settings &gt; registry entry &gt; default.
        </div>
      </section>

      <section className="flex flex-col gap-2">
        {admin.models.length === 0 && (
          <div className="glass-panel rounded-3xl p-4 text-neutral-400">
            No registry entries yet — reachable models still show under Router above.
          </div>
        )}
        {admin.models.map((entry) => (
          <ModelRow
            key={`${entry.id}:${(entry.tags ?? []).join(",")}:${entry.effort ?? ""}`}
            entry={entry}
            reachable={admin.reachableModelIds.includes(entry.id)}
            effectiveEffort={props.effectiveEffort(entry.id)}
            disabled={busy}
            onSave={(next) => {
              void run(() => props.onUpsertModel(next), `Saved ${next.id}.`);
            }}
            onDelete={() => {
              void run(() => props.onDeleteModel(entry.id), `Deleted ${entry.id}.`);
            }}
          />
        ))}
      </section>

      <form
        className="glass-panel mt-4 flex flex-wrap items-end gap-3 rounded-3xl p-5"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const id = String(form.get("new-id") ?? "").trim();
          if (id === "") {
            setNotice("New model needs an id.");
            return;
          }
          const effortRaw = String(form.get("new-effort") ?? "");
          void run(
            () =>
              props.onUpsertModel({
                id,
                tags: parseListInput(String(form.get("new-tags") ?? "")),
                ...(effortRaw !== ""
                  ? { effort: effortRaw as ReasoningEffort }
                  : {}),
              }),
            `Added ${id}.`,
          );
          event.currentTarget.reset();
        }}
      >
        <label className="text-xs text-neutral-400">
          New model id
          <input
            name="new-id"
            className="glass-input mt-1 block rounded-full px-3 py-1.5 text-neutral-100"
            placeholder="provider/model"
          />
        </label>
        <label className="text-xs text-neutral-400">
          Tags (comma separated)
          <input
            name="new-tags"
            className="glass-input mt-1 block rounded-full px-3 py-1.5 text-neutral-100"
            placeholder="fast, coding"
          />
        </label>
        <label className="text-xs text-neutral-400">
          Effort
          <select
            name="new-effort"
            className="glass-input mt-1 block rounded-full px-3 py-1.5 text-neutral-100 [&>option]:text-neutral-900"
          >
            <option value="">(inherit)</option>
            {EFFORTS.map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          disabled={busy}
          className="glass-chip rounded-full px-4 py-1.5 font-medium text-neutral-50 disabled:opacity-40"
        >
          Add model
        </button>
      </form>
      <div className="mt-2 text-xs text-neutral-500">Registry: {admin.modelsPath ?? "…"}</div>
    </div>
  );
}

function ModelRow(props: {
  entry: ModelEntry;
  reachable: boolean;
  effectiveEffort: string;
  disabled: boolean;
  onSave(entry: ModelEntry): void;
  onDelete(): void;
}) {
  const { entry } = props;
  const benchmarks = Object.entries(entry.benchmarks ?? {})
    .slice(0, 3)
    .map(([name, score]) => `${name} ${score}`)
    .join(" · ");
  const cost =
    entry.cost !== undefined
      ? `$${entry.cost.inputUsdPerMillionTokens ?? "—"}/$${entry.cost.outputUsdPerMillionTokens ?? "—"} per Mtok`
      : "—";
  const latency =
    entry.latency !== undefined
      ? `ttft ${entry.latency.timeToFirstTokenMs ?? "—"}ms · ${entry.latency.outputTokensPerSecond ?? "—"} tok/s`
      : "—";
  return (
    <form
      className="glass-panel flex flex-wrap items-end gap-3 rounded-3xl p-4"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const effortRaw = String(form.get("effort") ?? "");
        const next: ModelEntry = {
          id: entry.id,
          tags: parseListInput(String(form.get("tags") ?? "")),
          ...(entry.benchmarks !== undefined ? { benchmarks: entry.benchmarks } : {}),
          ...(entry.cost !== undefined ? { cost: entry.cost } : {}),
          ...(entry.latency !== undefined ? { latency: entry.latency } : {}),
          ...(entry.effort !== undefined ? { effort: entry.effort } : {}),
        };
        if (effortRaw === "") {
          delete next.effort;
        } else {
          next.effort = effortRaw as ReasoningEffort;
        }
        // Benchmarks/cost/latency numeric overrides.
        const benchName = String(form.get("bench-name") ?? "").trim();
        const benchScore = numOrUndefined(String(form.get("bench-score") ?? ""));
        if (benchName !== "" && benchScore !== undefined) {
          next.benchmarks = { ...(entry.benchmarks ?? {}), [benchName]: benchScore };
        }
        const inputCost = numOrUndefined(String(form.get("cost-in") ?? ""));
        const outputCost = numOrUndefined(String(form.get("cost-out") ?? ""));
        if (inputCost !== undefined || outputCost !== undefined) {
          next.cost = {
            ...(entry.cost ?? {}),
            ...(inputCost !== undefined ? { inputUsdPerMillionTokens: inputCost } : {}),
            ...(outputCost !== undefined ? { outputUsdPerMillionTokens: outputCost } : {}),
          };
        }
        props.onSave(next);
      }}
    >
      <div className="min-w-44">
        <div className="font-medium text-white">
          {entry.id}{" "}
          <span
            className={`ml-1 rounded-full px-2 py-0.5 text-[10px] ${
              props.reachable ? "bg-emerald-400/25 text-emerald-100" : "bg-white/10 text-neutral-400"
            }`}
          >
            {props.reachable ? "reachable" : "not reachable"}
          </span>
        </div>
        <div className="text-xs text-neutral-400">
          benchmarks: {benchmarks || "—"} · cost: {cost} · {latency}
        </div>
        <div className="text-xs text-neutral-500">effective effort: {props.effectiveEffort}</div>
      </div>
      <label className="text-xs text-neutral-400">
        Tags
        <input
          name="tags"
          defaultValue={(entry.tags ?? []).join(", ")}
          className="glass-input mt-1 block rounded-full px-3 py-1.5 text-neutral-100"
        />
      </label>
      <label className="text-xs text-neutral-400">
        Effort
        <select
          name="effort"
          defaultValue={entry.effort ?? ""}
          className="glass-input mt-1 block rounded-full px-3 py-1.5 text-neutral-100 [&>option]:text-neutral-900"
        >
          <option value="">(inherit)</option>
          {EFFORTS.map((effort) => (
            <option key={effort} value={effort}>
              {effort}
            </option>
          ))}
        </select>
      </label>
      <label className="text-xs text-neutral-400">
        Benchmark name/score
        <span className="mt-1 flex gap-1">
          <input
            name="bench-name"
            className="glass-input w-24 rounded-full px-2 py-1.5 text-neutral-100"
            placeholder="swe-bench"
          />
          <input
            name="bench-score"
            className="glass-input w-20 rounded-full px-2 py-1.5 text-neutral-100"
            placeholder="72.5"
          />
        </span>
      </label>
      <label className="text-xs text-neutral-400">
        Cost in/out
        <span className="mt-1 flex gap-1">
          <input name="cost-in" className="glass-input w-20 rounded-full px-2 py-1.5 text-neutral-100" placeholder="$/M in" />
          <input name="cost-out" className="glass-input w-20 rounded-full px-2 py-1.5 text-neutral-100" placeholder="$/M out" />
        </span>
      </label>
      <button
        type="submit"
        disabled={props.disabled}
        className="glass-chip rounded-full bg-sky-400/30 px-3 py-1.5 text-white disabled:opacity-40"
      >
        Save
      </button>
      <button
        type="button"
        disabled={props.disabled}
        className="glass-chip rounded-full px-3 py-1.5 text-rose-200 disabled:opacity-40"
        onClick={props.onDelete}
      >
        Delete
      </button>
    </form>
  );
}

function ChannelsPage(props: {
  status: ChannelsStatusWire | undefined;
  path: string | undefined;
  onSave(config: ChannelsConfigWire): Promise<void>;
}) {
  const status = props.status;
  const [telegramEnabled, setTelegramEnabled] = useState(false);
  const [botToken, setBotToken] = useState("");
  const [tgChats, setTgChats] = useState("");
  const [tgUsers, setTgUsers] = useState("");
  const [larkEnabled, setLarkEnabled] = useState(false);
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [region, setRegion] = useState<"feishu" | "lark">("lark");
  const [larkChats, setLarkChats] = useState("");
  const [larkUsers, setLarkUsers] = useState("");
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const hydrated = useRef(false);

  // Hydrate once the status first arrives (allowlists + enable flags).
  if (!hydrated.current && status !== undefined) {
    hydrated.current = true;
    setTelegramEnabled(status.telegram.configured);
    setTgChats((status.telegram.allowChatIds ?? []).join(", "));
    setTgUsers((status.telegram.allowUserIds ?? []).join(", "));
    setLarkEnabled(status.lark.configured);
    setRegion(status.lark.region ?? "lark");
    setLarkChats((status.lark.allowChatIds ?? []).join(", "));
    setLarkUsers((status.lark.allowUserIds ?? []).join(", "));
  }

  const save = async (): Promise<void> => {
    setNotice(undefined);
    const config: ChannelsConfigWire = {};
    if (telegramEnabled) {
      config.telegram = {
        botToken,
        ...(parseListInput(tgChats).length > 0
          ? { allowChatIds: parseListInput(tgChats) }
          : {}),
        ...(parseListInput(tgUsers).length > 0
          ? { allowUserIds: parseListInput(tgUsers) }
          : {}),
      };
    }
    if (larkEnabled) {
      config.lark = {
        appId,
        appSecret,
        region,
        ...(parseListInput(larkChats).length > 0
          ? { allowChatIds: parseListInput(larkChats) }
          : {}),
        ...(parseListInput(larkUsers).length > 0
          ? { allowUserIds: parseListInput(larkUsers) }
          : {}),
      };
    }
    try {
      await props.onSave(config);
      setBotToken("");
      setAppSecret("");
      setNotice("Channels saved — restart `anon channels` to apply.");
    } catch (error) {
      setNotice(`Failed: ${errorMessage(error)}`);
    }
  };

  const inputCls = "glass-input mt-1 block w-full rounded-2xl px-3 py-2 text-neutral-100";
  return (
    <div className="max-w-3xl">
      {notice !== undefined && (
        <div className="glass-panel mb-4 rounded-2xl p-3 text-neutral-100">{notice}</div>
      )}
      <section className="glass-panel mb-4 rounded-3xl p-5">
        <label className="flex items-center gap-2 font-semibold text-white">
          <input
            type="checkbox"
            checked={telegramEnabled}
            onChange={(event) => {
              setTelegramEnabled(event.target.checked);
            }}
          />
          Telegram
          <span className="text-xs font-normal text-neutral-400">
            {status?.telegram.configured ? "configured" : "not configured"}
          </span>
        </label>
        {telegramEnabled && (
          <div className="mt-3 flex flex-col gap-3">
            <label className="text-xs text-neutral-400">
              Bot token
              <input
                type="password"
                className={inputCls}
                value={botToken}
                placeholder={
                  status?.telegram.configured
                    ? "saved — leave blank to keep"
                    : "123456:AA… from @BotFather"
                }
                onChange={(event) => {
                  setBotToken(event.target.value);
                }}
              />
            </label>
            <label className="text-xs text-neutral-400">
              Allow chat IDs (comma/newline separated, empty = allow all permitted by framework)
              <textarea
                className={inputCls}
                rows={2}
                value={tgChats}
                onChange={(event) => {
                  setTgChats(event.target.value);
                }}
              />
            </label>
            <label className="text-xs text-neutral-400">
              Allow user IDs
              <textarea
                className={inputCls}
                rows={2}
                value={tgUsers}
                onChange={(event) => {
                  setTgUsers(event.target.value);
                }}
              />
            </label>
          </div>
        )}
      </section>

      <section className="glass-panel mb-4 rounded-3xl p-5">
        <label className="flex items-center gap-2 font-semibold text-white">
          <input
            type="checkbox"
            checked={larkEnabled}
            onChange={(event) => {
              setLarkEnabled(event.target.checked);
            }}
          />
          Lark / Feishu
          <span className="text-xs font-normal text-neutral-400">
            {status?.lark.configured
              ? `configured · app id …${status.lark.appIdTail ?? ""}`
              : "not configured"}
          </span>
        </label>
        {larkEnabled && (
          <div className="mt-3 flex flex-col gap-3">
            <div className="flex flex-wrap gap-3">
              <label className="min-w-48 flex-1 text-xs text-neutral-400">
                App ID
                <input
                  className={inputCls}
                  value={appId}
                  placeholder={
                    status?.lark.configured
                      ? `saved (…${status.lark.appIdTail ?? ""}) — blank keeps it`
                      : "cli_…"
                  }
                  onChange={(event) => {
                    setAppId(event.target.value);
                  }}
                />
              </label>
              <label className="min-w-48 flex-1 text-xs text-neutral-400">
                App secret
                <input
                  type="password"
                  className={inputCls}
                  value={appSecret}
                  placeholder={
                    status?.lark.configured ? "saved — leave blank to keep" : "…"
                  }
                  onChange={(event) => {
                    setAppSecret(event.target.value);
                  }}
                />
              </label>
              <label className="text-xs text-neutral-400">
                Region
                <select
                  className="glass-input mt-1 block rounded-full px-3 py-2 text-neutral-100 [&>option]:text-neutral-900"
                  value={region}
                  onChange={(event) => {
                    setRegion(event.target.value as "feishu" | "lark");
                  }}
                >
                  <option value="lark">lark</option>
                  <option value="feishu">feishu</option>
                </select>
              </label>
            </div>
            <label className="text-xs text-neutral-400">
              Allow chat IDs
              <textarea
                className={inputCls}
                rows={2}
                value={larkChats}
                onChange={(event) => {
                  setLarkChats(event.target.value);
                }}
              />
            </label>
            <label className="text-xs text-neutral-400">
              Allow user IDs
              <textarea
                className={inputCls}
                rows={2}
                value={larkUsers}
                onChange={(event) => {
                  setLarkUsers(event.target.value);
                }}
              />
            </label>
          </div>
        )}
      </section>

      <button
        type="button"
        className="glass-chip rounded-full bg-sky-400/30 px-5 py-2 font-medium text-white"
        onClick={() => {
          void save();
        }}
      >
        Save channels
      </button>
      <div className="mt-2 text-xs text-neutral-500">
        Config file: {props.path ?? "…"} (mode 0600). Unchecking a platform
        removes its section on save.
      </div>
    </div>
  );
}
