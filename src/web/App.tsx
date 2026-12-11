/** @jsxImportSource react */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SessionEventSubscription,
  SubscribeEventsOptions,
} from "../client/index.ts";
import type {
  CancelSessionResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  GetSessionStateResponse,
  ListSessionsResponse,
  ProtocolEvent,
  SendMessageRequest,
  SendMessageResponse,
} from "../protocol/index.ts";
import { WebUiState } from "./view.ts";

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
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * React port of the former vanilla WebUI (`main.ts`): sessions sidebar,
 * transcript, live Worker panel, and composer, driven by the DOM-free
 * {@link WebUiState} view model (reused unchanged) over the Session API.
 * Visual design: liquid-glass surfaces over an aurora gradient backdrop
 * (see `styles.css`); behavior is identical to the pre-React version.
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
  const [sessionTitle, setSessionTitle] = useState("");
  const [message, setMessage] = useState("");

  const bump = useCallback((): void => {
    setVersion((version) => version + 1);
  }, []);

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

  // Initial load: list sessions, then follow the first one (mirrors the
  // former initWebUi bootstrap).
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
    })();
  }, [refreshSessions, selectSession, state, bump]);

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

  const workerLines = state.workerLines(Date.now());
  const sendDisabled = state.busy || state.selectedSessionId === undefined;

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
      <aside className="glass-panel relative z-10 m-3 mr-0 flex w-60 shrink-0 flex-col overflow-y-auto rounded-3xl p-4">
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
                  void selectSession(session.id);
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
          value={sessionTitle}
          onChange={(event) => {
            setSessionTitle(event.target.value);
          }}
        />
        <button
          id="new-session-btn"
          type="button"
          className="glass-chip rounded-full px-3 py-1.5 font-medium text-neutral-50"
          onClick={() => {
            void createSession().catch((error: unknown) => {
              state.addSystemLine(`[error] ${errorMessage(error)}`);
              bump();
            });
          }}
        >
          New session
        </button>
      </aside>
      <main className="relative z-10 flex min-w-0 flex-1 flex-col gap-3 p-3">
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
          ref={transcriptRef}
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
            value={message}
            onChange={(event) => {
              setMessage(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void sendMessage();
              }
            }}
          />
          <button
            id="send-btn"
            type="button"
            className="glass-chip shrink-0 rounded-full bg-sky-400/30 px-4 py-1.5 font-medium text-white disabled:cursor-default disabled:opacity-40"
            disabled={sendDisabled}
            onClick={() => {
              void sendMessage();
            }}
          >
            Send
          </button>
          <button
            id="cancel-btn"
            type="button"
            className="glass-chip shrink-0 rounded-full px-3 py-1.5 text-neutral-200"
            onClick={() => {
              const sessionId = state.selectedSessionId;
              if (sessionId !== undefined) {
                void client.cancelSession(sessionId).catch(() => undefined);
              }
            }}
          >
            Cancel run
          </button>
        </div>
      </main>
    </div>
  );
}
