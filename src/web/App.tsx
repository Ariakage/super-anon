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
    <div className="flex h-screen bg-neutral-950 font-mono text-sm text-neutral-200">
      <aside className="flex w-56 shrink-0 flex-col overflow-y-auto border-r border-neutral-800 p-3">
        <h2 className="mb-2 text-[13px] font-semibold text-neutral-400">Sessions</h2>
        <div id="sessions" className="mb-3 flex flex-col gap-1">
          {state.sessions.map((session) => {
            const selected = session.id === state.selectedSessionId;
            return (
              <button
                key={session.id}
                type="button"
                className={
                  selected
                    ? "border border-neutral-700 bg-neutral-800 px-2.5 py-1.5 text-left text-sky-300"
                    : "border border-neutral-800 bg-neutral-900 px-2.5 py-1.5 text-left text-neutral-200"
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
          className="mb-2 border border-neutral-800 bg-neutral-900 px-2 py-1.5 text-neutral-200"
          placeholder="New session title (optional)"
          value={sessionTitle}
          onChange={(event) => {
            setSessionTitle(event.target.value);
          }}
        />
        <button
          id="new-session-btn"
          type="button"
          className="border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-neutral-200"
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
      <main className="flex min-w-0 flex-1 flex-col gap-2 p-3">
        <h2 id="session-heading" className="text-[13px] font-semibold text-neutral-400">
          {state.selectedSessionId
            ? `Session ${state.selectedSessionId.slice(0, 8)}`
            : "No session"}
        </h2>
        <div id="status-line" className="text-neutral-400">
          {state.busy ? "running" : state.status}
        </div>
        <pre
          id="workers"
          className="min-h-[3em] overflow-y-auto border border-neutral-800 bg-neutral-900 p-2 whitespace-pre-wrap"
        >
          {workerLines.length > 0 ? workerLines.join("\n") : "(no workers)"}
        </pre>
        <div
          id="transcript"
          ref={transcriptRef}
          className="flex-1 overflow-y-auto py-2"
        >
          {state.transcript.map((line, index) => {
            if (line.kind === "user") {
              return (
                <div key={index} className="whitespace-pre-wrap text-sky-300">
                  {`> ${line.text}`}
                </div>
              );
            }
            if (line.kind === "system") {
              return (
                <div key={index} className="whitespace-pre-wrap text-amber-300">
                  {`# ${line.text}`}
                </div>
              );
            }
            return (
              <div key={index} className="whitespace-pre-wrap text-neutral-100">
                {line.text}
              </div>
            );
          })}
        </div>
        <div className="flex items-start gap-2">
          <textarea
            id="message-input"
            className="min-w-0 flex-1 border border-neutral-800 bg-neutral-900 px-2 py-1.5 text-neutral-200"
            placeholder="Message the Router…"
            rows={3}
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
            className="border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-neutral-200 disabled:cursor-default disabled:opacity-50"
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
            className="border border-neutral-700 bg-neutral-900 px-2.5 py-1.5 text-neutral-200"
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
