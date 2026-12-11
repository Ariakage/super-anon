/** @jsxImportSource react */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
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
import {
  THEME_OPTIONS,
  applyThemePreference,
  readThemePreference,
  storeThemePreference,
  type ThemePreference,
} from "./theme.ts";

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

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function parseListInput(text: string): string[] {
  return text.split(/[\s,]+/).filter((part) => part.length > 0);
}

/** Badge style for a Worker state (queued, running, done, failed, timed_out). */
function stateBadgeClass(state: string): string {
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

function PageHeader(props: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div>
        <h1 className="page-title">{props.title}</h1>
        {props.description !== undefined && (
          <p className="page-desc">{props.description}</p>
        )}
      </div>
      {props.actions !== undefined && (
        <div className="page-actions">{props.actions}</div>
      )}
    </header>
  );
}

function Field(props: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      {props.children}
      {props.hint !== undefined && (
        <span className="field-hint">{props.hint}</span>
      )}
    </label>
  );
}

function Notice(props: { text: string; error?: boolean }) {
  const failed = props.error === true || props.text.startsWith("Failed");
  return (
    <div className={failed ? "notice notice-error" : "notice"}>
      {props.text}
    </div>
  );
}

/**
 * Multi-page WebUI over the Session API: a home dashboard that routes
 * to Chat (sessions/transcript/workers), Models (Router + registry
 * parameters), Routing (live model-selection diagram), and Channels
 * (Telegram/Lark credentials, write-only secrets). All pages are
 * driven by the DOM-free {@link WebUiState} plus admin reads; the
 * visual design is a restrained dark console (see `styles.css`).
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
  const [theme, setTheme] = useState<ThemePreference>(() =>
    readThemePreference(),
  );

  useEffect(() => {
    applyThemePreference(theme);
    storeThemePreference(theme);
  }, [theme]);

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
    <div className="app">
      <nav className="sidebar" aria-label="Primary">
        <div className="brand">
          <div className="brand-name">anon</div>
          <div className="brand-sub">super-agent console</div>
        </div>
        <div className="nav">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.view}
              type="button"
              className="nav-item"
              aria-current={view === item.view ? "page" : undefined}
              onClick={() => {
                setView(item.view);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="sidebar-foot">
          <div className="kv kv-theme">
            <span className="kv-label">theme:</span>
            <div className="seg" role="group" aria-label="Theme">
              {THEME_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className="seg-btn"
                  aria-pressed={theme === option.value}
                  onClick={() => {
                    setTheme(option.value);
                  }}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          <div className="kv">
            <span className="kv-label">router:</span>
            <span className="kv-value" title={settings?.routerModel ?? "—"}>
              {settings?.routerModel ?? "—"}
            </span>
          </div>
          <div className="kv">
            <span className="kv-label">chat:</span>
            <span
              className="kv-value"
              title={state.busy ? "running" : state.status}
            >
              {state.busy ? "running" : state.status}
            </span>
          </div>
          <div className="kv">
            <span className="kv-label">sessions:</span>
            <span className="kv-value">{state.sessions.length}</span>
          </div>
        </div>
      </nav>

      {view === "home" && (
        <main className="main">
          <div className="page">
            <PageHeader
              title="Welcome to anon"
              description="Choose where to go: chat with the Router, tune models, watch live routing decisions, or configure chat channels."
            />
            {admin.error !== undefined && (
              <Notice text={admin.error} error />
            )}
            <div className="tiles">
              <HomeCard
                title="Chat"
                blurb="Talk to the Router; watch Workers run beside the transcript."
                detail={`${plural(state.sessions.length, "session")} · ${state.busy ? "running" : state.status}`}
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
                detail={`${plural(state.selections.length, "recent selection")} · ${plural(state.workers.size, "worker")}`}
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
            <section className="panel mt-4">
              <h2 className="panel-title">Current wiring</h2>
              <dl className="dl">
                <dt>Router model</dt>
                <dd>{settings?.routerModel ?? "— (set in Models)"}</dd>
                <dt>Default effort</dt>
                <dd>{settings?.defaultEffort ?? "—"}</dd>
                <dt>ACP harnesses</dt>
                <dd>
                  {Object.keys(settings?.acpHarnesses ?? {}).join(", ") ||
                    "(none)"}
                </dd>
                <dt>Settings</dt>
                <dd>{admin.settingsPath ?? "…"}</dd>
                <dt>Registry</dt>
                <dd>{admin.modelsPath ?? "…"}</dd>
              </dl>
            </section>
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
        <main className="main">
          <div className="page">
            <PageHeader
              title="Models &amp; parameters"
              description="The Router model and default effort live in settings.json; the registry adds tags, effort, benchmarks, cost and latency per model. Edits apply to the next run."
              actions={
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    void loadAdmin();
                  }}
                >
                  Reload
                </button>
              }
            />
            {admin.error !== undefined && (
              <Notice text={admin.error} error />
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
          </div>
        </main>
      )}

      {view === "routing" && (
        <main className="main">
          <div className="page">
            <PageHeader
              title="How routing works now"
              description="The Router runs on one model and delegates subtasks through the model selector (score-ranked registry) to native Workers or named ACP harnesses. Picks stream live from the selected chat session."
            />
            <section className="panel">
              <RoutingDiagram
                state={state}
                routerModel={settings?.routerModel}
                reachableCount={admin.reachableModelIds.length}
                harnessNames={Object.keys(settings?.acpHarnesses ?? {})}
              />
            </section>
            <section className="mt-4">
              <h2 className="section-title">Recent model selections</h2>
              {state.selections.length === 0 ? (
                <div className="panel empty">
                  No selections yet — send a message in Chat and ask for
                  parallel subtasks; picks appear here in real time.
                </div>
              ) : (
                <div className="stack">
                  {[...state.selections].reverse().map((selection, index) => (
                    <SelectionCard key={index} selection={selection} />
                  ))}
                </div>
              )}
            </section>
          </div>
        </main>
      )}

      {view === "channels" && (
        <main className="main">
          <div className="page">
            <PageHeader
              title="Channels"
              description={
                <>
                  Credentials are write-only: the server never sends saved
                  secrets back. Leave a secret blank to keep the saved one.
                  Changes apply when{" "}
                  <code className="mono">anon channels</code> next starts.
                </>
              }
            />
            {admin.error !== undefined && (
              <Notice text={admin.error} error />
            )}
            <ChannelsPage
              status={admin.channels}
              path={admin.channelsPath}
              onSave={async (config) => {
                await client.saveChannels(config);
                await loadAdmin();
              }}
            />
          </div>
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
    <button type="button" onClick={props.onOpen} className="tile">
      <span className="tile-title">{props.title}</span>
      <span className="tile-blurb">{props.blurb}</span>
      <span className="tile-foot">
        <span className="tile-detail">{props.detail}</span>
        <span className="tile-open">Open →</span>
      </span>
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
  const workers = state.workerRows(Date.now());
  const sendDisabled = state.busy || state.selectedSessionId === undefined;
  return (
    <div className="chat">
      <aside className="chat-sessions">
        <h2 className="chat-sessions-head">Sessions</h2>
        <div id="sessions" className="session-list">
          {state.sessions.length === 0 && (
            <div className="session-empty">
              No sessions yet — create one below.
            </div>
          )}
          {state.sessions.map((session) => {
            const selected = session.id === state.selectedSessionId;
            return (
              <button
                key={session.id}
                type="button"
                className="session-item"
                aria-current={selected ? "true" : undefined}
                title={session.title ?? "Session"}
                onClick={() => {
                  props.onSelectSession(session.id);
                }}
              >
                <span className="session-title">
                  {session.title ?? "Session"}
                </span>
                <span className="session-id">{session.id.slice(0, 8)}</span>
              </button>
            );
          })}
        </div>
        <div className="chat-sessions-foot">
          <input
            id="session-title"
            className="input"
            placeholder="New session title (optional)"
            value={props.sessionTitle}
            onChange={(event) => {
              props.onSessionTitleChange(event.target.value);
            }}
          />
          <button
            id="new-session-btn"
            type="button"
            className="btn"
            onClick={props.onCreateSession}
          >
            New session
          </button>
        </div>
      </aside>
      <main className="chat-main">
        <header className="chat-head">
          <h2 id="session-heading" className="chat-title">
            {state.selectedSessionId === undefined ? "No session" : "Session"}
            {state.selectedSessionId !== undefined && (
              <span className="chat-id">
                {state.selectedSessionId.slice(0, 8)}
              </span>
            )}
          </h2>
          <span id="status-line" className="badge">
            <span className={state.busy ? "dot dot-live" : "dot"} />
            {state.busy ? "running" : state.status}
          </span>
        </header>
        <div id="transcript" ref={props.transcriptRef} className="transcript">
          {state.transcript.length === 0 ? (
            <div className="transcript-empty">No messages yet — say hi.</div>
          ) : (
            state.transcript.map((line, index) => {
              if (line.kind === "system") {
                return (
                  <div key={index} className="msg-system">
                    {line.text}
                  </div>
                );
              }
              return (
                <div
                  key={index}
                  className={line.kind === "user" ? "msg msg-user" : "msg"}
                >
                  <div className="msg-role">
                    {line.kind === "user" ? "You" : "Router"}
                  </div>
                  <div className="msg-body">{line.text}</div>
                </div>
              );
            })
          )}
        </div>
        <div className="composer">
          <textarea
            id="message-input"
            className="textarea"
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
            className="btn btn-primary"
            disabled={sendDisabled}
            onClick={props.onSend}
          >
            Send
          </button>
          <button
            id="cancel-btn"
            type="button"
            className="btn"
            disabled={!state.busy}
            onClick={props.onCancel}
          >
            Cancel run
          </button>
        </div>
      </main>
      <aside id="workers" className="chat-workers">
        <h2 className="chat-sessions-head">Workers</h2>
        {workers.length === 0 ? (
          <div className="worker-empty">No workers in this session yet.</div>
        ) : (
          <div className="worker-list">
            {workers.map((worker) => (
              <div key={worker.workItemId} className="worker">
                <div className="worker-head">
                  <span className="worker-id">
                    {worker.workItemId.slice(0, 8)}
                  </span>
                  <span className={stateBadgeClass(worker.state)}>
                    {worker.state}
                  </span>
                </div>
                <div className="worker-meta" title={worker.modelId ?? "—"}>
                  {worker.kindLabel} · {worker.modelId ?? "—"}
                </div>
                <div className="worker-elapsed">{worker.elapsed}</div>
              </div>
            ))}
          </div>
        )}
      </aside>
    </div>
  );
}

function Connector(props: { active: boolean; label: string }) {
  return (
    <div className={props.active ? "connector connector-active" : "connector"}>
      <div className="connector-line" />
      <div className="connector-label">{props.label}</div>
    </div>
  );
}

function DiagramNode(props: {
  title: string;
  lines: readonly string[];
  highlight?: boolean;
}) {
  return (
    <div className={props.highlight ? "node node-active" : "node"}>
      <div className="node-title">{props.title}</div>
      {props.lines.map((line, index) => (
        <div key={index} className="node-line" title={line}>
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
  const workerRunning = workers.some((worker) => worker.state === "running");
  return (
    <div>
      <div className="flow">
        <DiagramNode title="You" lines={["chat · telegram · lark"]} />
        <Connector active={running} label="message" />
        <DiagramNode
          title="Router"
          lines={[props.routerModel ?? "no router model set"]}
          highlight={running}
        />
        <Connector active={running} label="rank + dispatch" />
        <DiagramNode
          title="Model selector"
          lines={[
            plural(props.reachableCount, "reachable model"),
            "score = benchmarks − cost/latency",
          ]}
        />
        <Connector active={workerRunning} label="subtasks" />
        <DiagramNode
          title="Workers"
          lines={
            workers.length === 0
              ? ["(none yet this session)"]
              : workers.slice(0, 4).map(
                  (worker) =>
                    `${worker.harness ? `acp/${worker.harness}` : worker.kind} · ${worker.modelId ?? "—"} · ${worker.state}`,
                )
          }
          highlight={workerRunning}
        />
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
        <span className="badge">
          session: {state.selectedSessionId?.slice(0, 8) ?? "pick one in Chat"}
        </span>
        <span className={running ? "badge badge-ok" : "badge"}>
          {running ? "running" : state.status}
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
    <div className="panel">
      <div className="selection-head">
        <span className="badge badge-accent">{selection.taskType}</span>
        <span className="selection-arrow">pick</span>
        <span className="selection-pick">{selection.pick ?? "—"}</span>
        <span className="selection-age">
          {formatElapsed(Date.now() - selection.atMs)} ago
        </span>
      </div>
      <div className="rank-list">
        {selection.ranking.slice(0, 5).map((entry) => {
          const picked = entry.modelId === selection.pick;
          return (
            <div key={entry.modelId} className="rank-row">
              <span className="rank-num">#{entry.rank}</span>
              <span
                className={
                  picked ? "rank-model rank-model-picked" : "rank-model"
                }
                title={entry.modelId}
              >
                {entry.modelId}
              </span>
              <span className="rank-bar">
                <span
                  style={{
                    width: `${Math.max(2, ((entry.score ?? 0) / maxScore) * 100)}%`,
                  }}
                />
              </span>
              <span className="rank-score">
                {entry.score !== undefined ? entry.score.toFixed(3) : "—"}
              </span>
            </div>
          );
        })}
      </div>
      {selection.reasons.length > 0 && (
        <div className="selection-reasons">
          {selection.reasons.join("; ")}
        </div>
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
    <div className="stack">
      {notice !== undefined && <Notice text={notice} />}
      <section className="panel">
        <h2 className="panel-title">Router</h2>
        <div className="form-grid">
          <Field label="Router model">
            <select
              className="select"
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
          </Field>
          <Field label="Default effort">
            <select
              className="select"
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
          </Field>
          <div className="row-actions row-actions-start">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || settings === undefined}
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
                void run(
                  () => props.onSaveSettings(next),
                  "Router settings saved — applies to the next run.",
                );
              }}
            >
              Save router settings
            </button>
          </div>
        </div>
        <p className="field-hint mt-3">
          Settings file: <span className="mono">{admin.settingsPath ?? "…"}</span>{" "}
          · Effort precedence: per-model settings &gt; registry entry &gt;
          default.
        </p>
      </section>

      <section className="stack">
        <h2 className="section-title">Registry</h2>
        {admin.models.length === 0 && (
          <div className="panel empty">
            No registry entries yet — reachable models still show under Router
            above.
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
              void run(
                () => props.onDeleteModel(entry.id),
                `Deleted ${entry.id}.`,
              );
            }}
          />
        ))}
      </section>

      <form
        className="panel"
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
        <h2 className="panel-title">Add model</h2>
        <div className="form-grid">
          <Field label="New model id">
            <input
              name="new-id"
              className="input"
              placeholder="provider/model"
            />
          </Field>
          <Field label="Tags (comma separated)">
            <input
              name="new-tags"
              className="input"
              placeholder="fast, coding"
            />
          </Field>
          <Field label="Effort">
            <select name="new-effort" className="select">
              <option value="">(inherit)</option>
              {EFFORTS.map((effort) => (
                <option key={effort} value={effort}>
                  {effort}
                </option>
              ))}
            </select>
          </Field>
          <div className="row-actions row-actions-start">
            <button type="submit" className="btn" disabled={busy}>
              Add model
            </button>
          </div>
        </div>
        <p className="field-hint mt-3">
          Registry: <span className="mono">{admin.modelsPath ?? "…"}</span>
        </p>
      </form>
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
      className="panel"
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
      <div className="model-head">
        <span className="model-id">{entry.id}</span>
        <span className={props.reachable ? "badge badge-ok" : "badge"}>
          {props.reachable ? "reachable" : "not reachable"}
        </span>
        <span className="model-effort">
          effective effort: {props.effectiveEffort}
        </span>
      </div>
      <div className="model-meta">
        benchmarks: {benchmarks || "—"} · cost: {cost} · {latency}
      </div>
      <div className="form-grid mt-3">
        <Field label="Tags">
          <input
            name="tags"
            defaultValue={(entry.tags ?? []).join(", ")}
            className="input"
          />
        </Field>
        <Field label="Effort">
          <select
            name="effort"
            defaultValue={entry.effort ?? ""}
            className="select"
          >
            <option value="">(inherit)</option>
            {EFFORTS.map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Benchmark name / score">
          <span className="pair">
            <input
              name="bench-name"
              className="input"
              placeholder="swe-bench"
            />
            <input name="bench-score" className="input" placeholder="72.5" />
          </span>
        </Field>
        <Field label="Cost in / out ($ per Mtok)">
          <span className="pair">
            <input name="cost-in" className="input" placeholder="in" />
            <input name="cost-out" className="input" placeholder="out" />
          </span>
        </Field>
        <div className="row-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={props.disabled}
          >
            Save
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={props.disabled}
            onClick={props.onDelete}
          >
            Delete
          </button>
        </div>
      </div>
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

  const allowHint =
    "Comma or newline separated. With no ids in either list, every chat and user is denied.";
  return (
    <div className="stack max-w-[720px]">
      {notice !== undefined && <Notice text={notice} />}
      <section className="panel">
        <label className="toggle">
          <input
            type="checkbox"
            checked={telegramEnabled}
            onChange={(event) => {
              setTelegramEnabled(event.target.checked);
            }}
          />
          <span className="toggle-title">Telegram</span>
          <span
            className={status?.telegram.configured ? "badge badge-ok" : "badge"}
          >
            {status?.telegram.configured ? "configured" : "not configured"}
          </span>
        </label>
        {telegramEnabled && (
          <div className="form-stack">
            <Field label="Bot token">
              <input
                type="password"
                className="input"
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
            </Field>
            <Field label="Allow chat IDs" hint={allowHint}>
              <textarea
                className="textarea"
                rows={2}
                value={tgChats}
                onChange={(event) => {
                  setTgChats(event.target.value);
                }}
              />
            </Field>
            <Field label="Allow user IDs" hint={allowHint}>
              <textarea
                className="textarea"
                rows={2}
                value={tgUsers}
                onChange={(event) => {
                  setTgUsers(event.target.value);
                }}
              />
            </Field>
          </div>
        )}
      </section>

      <section className="panel">
        <label className="toggle">
          <input
            type="checkbox"
            checked={larkEnabled}
            onChange={(event) => {
              setLarkEnabled(event.target.checked);
            }}
          />
          <span className="toggle-title">Lark / Feishu</span>
          <span
            className={status?.lark.configured ? "badge badge-ok" : "badge"}
          >
            {status?.lark.configured
              ? `configured · app id …${status.lark.appIdTail ?? ""}`
              : "not configured"}
          </span>
        </label>
        {larkEnabled && (
          <div className="form-stack">
            <div className="form-grid">
              <Field label="App ID">
                <input
                  className="input"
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
              </Field>
              <Field label="App secret">
                <input
                  type="password"
                  className="input"
                  value={appSecret}
                  placeholder={
                    status?.lark.configured ? "saved — leave blank to keep" : "…"
                  }
                  onChange={(event) => {
                    setAppSecret(event.target.value);
                  }}
                />
              </Field>
              <Field label="Region">
                <select
                  className="select"
                  value={region}
                  onChange={(event) => {
                    setRegion(event.target.value as "feishu" | "lark");
                  }}
                >
                  <option value="lark">lark</option>
                  <option value="feishu">feishu</option>
                </select>
              </Field>
            </div>
            <Field label="Allow chat IDs" hint={allowHint}>
              <textarea
                className="textarea"
                rows={2}
                value={larkChats}
                onChange={(event) => {
                  setLarkChats(event.target.value);
                }}
              />
            </Field>
            <Field label="Allow user IDs" hint={allowHint}>
              <textarea
                className="textarea"
                rows={2}
                value={larkUsers}
                onChange={(event) => {
                  setLarkUsers(event.target.value);
                }}
              />
            </Field>
          </div>
        )}
      </section>

      <div className="row-actions row-actions-start">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            void save();
          }}
        >
          Save channels
        </button>
      </div>
      <p className="field-hint">
        Config file: <span className="mono">{props.path ?? "…"}</span> (mode
        0600). Unchecking a platform removes its section on save.
      </p>
    </div>
  );
}
