import {
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  client,
  ndJsonStream,
} from "@agentclientprotocol/sdk";
import type {
  ClientConnection,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import type {
  WorkerRunner,
  WorkerRunnerOutcome,
  WorkerWorkItem,
  WorkerRunContext,
} from "../workers/types.ts";
import type {
  AcpPermissionRequestInfo,
  AcpWorkerDeps,
  AcpPermissionPolicy,
} from "./types.ts";

/**
 * ACP Worker runner (V1-06, decisions 0002, 0005 and 0010).
 *
 * Starts one harness process per work item, speaks ACP protocol
 * version 1 over its stdio streams with the official SDK, streams
 * text and tool-call announcements to the run context, and maps the
 * prompt outcome onto the shared WorkerRunner contract. Harness
 * output is untrusted input: messages are validated by the SDK and
 * re-checked here before use, permission requests default to denial,
 * and harness failures come back as failed outcomes instead of
 * throwing. The process is always terminated and awaited before the
 * run settles, so no harness process is left behind.
 */

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const TERMINATE_GRACE_MS = 500;
const EXIT_GRACE_MS = 100;

type PhaseResult<T> =
  | { type: "value"; value: T }
  | { type: "error"; error: unknown }
  | { type: "exit"; code: number }
  | { type: "aborted" }
  | { type: "timeout" };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNonEmptyStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => typeof entry === "string" && entry !== "")
  );
}

/** The default policy never grants more than anon itself holds: deny. */
const denyAll: AcpPermissionPolicy = () => "deny";

export function createAcpWorkerRunner(deps: AcpWorkerDeps): WorkerRunner {
  if (deps === undefined || deps === null || typeof deps !== "object") {
    throw new TypeError("createAcpWorkerRunner requires a deps object");
  }
  if (!isNonEmptyStringArray(deps.command)) {
    throw new TypeError("createAcpWorkerRunner requires a non-empty command array");
  }
  if (
    deps.permissionPolicy !== undefined &&
    typeof deps.permissionPolicy !== "function"
  ) {
    throw new TypeError("createAcpWorkerRunner permissionPolicy must be a function");
  }
  const startupTimeoutMs = deps.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs <= 0) {
    throw new TypeError(
      `createAcpWorkerRunner startupTimeoutMs must be a positive number, got ${String(deps.startupTimeoutMs)}`,
    );
  }
  const command = [...deps.command];
  const commandLabel = command.join(" ");
  const policy = deps.permissionPolicy ?? denyAll;

  const runner: WorkerRunner = {
    kind: "acp",
    ...(deps.harness !== undefined ? { harness: deps.harness } : {}),
    async run(item: WorkerWorkItem, context: WorkerRunContext): Promise<WorkerRunnerOutcome> {
      if (
        item === undefined ||
        item === null ||
        typeof item !== "object" ||
        typeof item.task !== "string" ||
        item.task === ""
      ) {
        throw new TypeError("ACP worker run requires a work item with a non-empty task");
      }

      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) {
          env[key] = value;
        }
      }
      Object.assign(env, deps.env);

      let proc: Bun.Subprocess<"pipe", "pipe", "inherit">;
      try {
        proc = Bun.spawn({
          cmd: command,
          env,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "inherit",
          // Own process group, so cleanup can signal the whole tree:
          // harness shims spawn grandchildren (e.g. codex app-server)
          // that would otherwise survive as orphans.
          detached: true,
          ...(deps.cwd === undefined ? {} : { cwd: deps.cwd }),
        });
      } catch (error) {
        return {
          status: "failed",
          failure: {
            kind: "error",
            message: `failed to start ACP harness ${commandLabel}: ${errorMessage(error)}`,
          },
        };
      }

      let exitCode: number | undefined;
      const exited: Promise<number> = proc.exited.then((code) => {
        exitCode = code;
        return code;
      });

      let accumulated = "";
      const seenToolCalls = new Set<string>();

      const emit = (text: string): void => {
        try {
          context.onOutput(text);
        } catch {
          // A broken output sink must not break the run or the summary.
        }
      };

      const handlePermission = async (
        info: AcpPermissionRequestInfo,
      ): Promise<RequestPermissionResponse> => {
        let decision: string;
        try {
          decision = await policy(info);
        } catch {
          decision = "deny";
        }
        if (decision === "allow") {
          const option =
            info.options.find((candidate) => candidate.kind === "allow_once") ??
            info.options.find((candidate) => candidate.kind === "allow_always");
          if (option !== undefined) {
            return { outcome: { outcome: "selected", optionId: option.optionId } };
          }
        }
        return { outcome: { outcome: "cancelled" } };
      };

      const app = client({ name: "anon" });
      app.onNotification(CLIENT_METHODS.session_update, (handlerContext) => {
        const update = handlerContext.params.update;
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = update.content;
          if (content.type === "text" && typeof content.text === "string") {
            accumulated += content.text;
            emit(content.text);
          }
          return;
        }
        if (update.sessionUpdate === "agent_thought_chunk") {
          return;
        }
        if (
          update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "tool_call_update"
        ) {
          const toolCallId = update.toolCallId;
          if (typeof toolCallId === "string" && !seenToolCalls.has(toolCallId)) {
            seenToolCalls.add(toolCallId);
            const title =
              (typeof update.title === "string" && update.title !== ""
                ? update.title
                : undefined) ??
              (typeof update.name === "string" && update.name !== ""
                ? update.name
                : undefined) ??
              "tool";
            emit(`[tool] ${title}\n`);
          }
        }
      });
      app.onRequest(CLIENT_METHODS.session_request_permission, async (handlerContext) => {
        const params = handlerContext.params;
        const toolCall = params.toolCall;
        const info: AcpPermissionRequestInfo = {
          sessionId: typeof params.sessionId === "string" ? params.sessionId : "",
          ...(typeof toolCall.toolCallId === "string"
            ? { toolCallId: toolCall.toolCallId }
            : {}),
          ...(typeof toolCall.title === "string" ? { title: toolCall.title } : {}),
          ...(typeof toolCall.kind === "string" ? { kind: toolCall.kind } : {}),
          ...("rawInput" in toolCall && toolCall.rawInput !== undefined
            ? { rawInput: toolCall.rawInput }
            : {}),
          options: Array.isArray(params.options)
            ? params.options
                .filter(
                  (option) =>
                    typeof option.optionId === "string" && typeof option.kind === "string",
                )
                .map((option) => ({
                  optionId: option.optionId,
                  kind: option.kind,
                  ...(typeof option.name === "string" ? { name: option.name } : {}),
                }))
            : [],
        };
        return handlePermission(info);
      });

      let connection: ClientConnection | undefined;
      let sessionId: string | undefined;
      let aborted = false;
      let resolveAbort: ((value: "aborted") => void) | undefined;
      const abortPromise = new Promise<"aborted">((resolve) => {
        resolveAbort = resolve;
      });
      const onAbort = (): void => {
        if (aborted) {
          return;
        }
        aborted = true;
        resolveAbort?.("aborted");
        if (connection !== undefined && sessionId !== undefined) {
          connection.agent.notify("session/cancel", { sessionId }).catch(() => undefined);
        }
      };

      const racePhase = async <T>(
        promise: Promise<T>,
        timeoutMs?: number,
      ): Promise<PhaseResult<T>> => {
        const branches: Promise<PhaseResult<T>>[] = [
          promise.then(
            (value): PhaseResult<T> => ({ type: "value", value }),
            (error): PhaseResult<T> => ({ type: "error", error }),
          ),
          exited.then((code): PhaseResult<T> => ({ type: "exit", code })),
          abortPromise.then((): PhaseResult<T> => ({ type: "aborted" })),
        ];
        if (timeoutMs !== undefined) {
          branches.push(
            new Promise<PhaseResult<T>>((resolve) => {
              setTimeout(() => resolve({ type: "timeout" }), timeoutMs);
            }),
          );
        }
        return Promise.race(branches);
      };

      const cancelledOutcome = (): WorkerRunnerOutcome => ({
        status: "failed",
        failure: { kind: "error", message: "ACP session cancelled" },
      });

      const abnormalExitOutcome = (code: number): WorkerRunnerOutcome => ({
        status: "failed",
        failure: {
          kind: "abnormal_exit",
          message: `harness exited (code ${code})`,
        },
      });

      const classifyFailure = async (
        phase: PhaseResult<never>,
        phaseLabel: string,
      ): Promise<WorkerRunnerOutcome> => {
        if (phase.type === "exit") {
          return aborted ? cancelledOutcome() : abnormalExitOutcome(phase.code);
        }
        if (phase.type === "aborted") {
          return cancelledOutcome();
        }
        if (phase.type === "timeout") {
          return {
            status: "failed",
            failure: {
              kind: "error",
              message: `ACP harness ${commandLabel} did not respond to ${phaseLabel} within ${startupTimeoutMs}ms`,
            },
          };
        }
        // Prompt/phase rejection: an exit that races the rejection is
        // still an abnormal exit, so give the exit promise a brief
        // grace window before classifying as a plain error.
        if (exitCode === undefined) {
          const grace = await Promise.race([
            exited.then(() => "exited" as const),
            new Promise<"pending">((resolve) => {
              setTimeout(() => resolve("pending"), EXIT_GRACE_MS);
            }),
          ]);
          if (grace === "pending") {
            // fall through to aborted/error classification below
          }
        }
        if (exitCode !== undefined) {
          return aborted ? cancelledOutcome() : abnormalExitOutcome(exitCode);
        }
        if (aborted) {
          return cancelledOutcome();
        }
        return {
          status: "failed",
          failure: {
            kind: "error",
            message:
              phase.type === "error"
                ? errorMessage(phase.error)
                : `ACP harness ${commandLabel} failed during ${phaseLabel}`,
          },
        };
      };

      const signalTree = (signal: "SIGTERM" | "SIGKILL"): void => {
        try {
          process.kill(-proc.pid, signal);
          return;
        } catch {
          // Not a group leader or already gone: signal the child only.
        }
        try {
          proc.kill(signal);
        } catch {
          // Process may already be gone.
        }
      };

      const terminate = async (): Promise<void> => {
        if (exitCode !== undefined) {
          return;
        }
        signalTree("SIGTERM");
        const exitedInGrace = await Promise.race([
          exited.then(() => true),
          new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(false), TERMINATE_GRACE_MS);
          }),
        ]);
        if (!exitedInGrace) {
          signalTree("SIGKILL");
          await exited.catch(() => undefined);
        }
      };

      context.signal.addEventListener("abort", onAbort, { once: true });
      if (context.signal.aborted) {
        onAbort();
      }

      try {
        const stdinSink = proc.stdin;
        const writable = new WritableStream<Uint8Array>({
          write(chunk) {
            stdinSink.write(chunk);
          },
          close() {
            try {
              stdinSink.end();
            } catch {
              // stdin may already be closed
            }
          },
          abort() {
            try {
              stdinSink.end();
            } catch {
              // stdin may already be closed
            }
          },
        });
        connection = app.connect(ndJsonStream(writable, proc.stdout));
        const agent = connection.agent;

        const initPhase = await racePhase(
          agent.request("initialize", {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: "anon", version: "0.0.0" },
            clientCapabilities: {},
          }),
          startupTimeoutMs,
        );
        if (initPhase.type !== "value") {
          return await classifyFailure(initPhase, "initialize");
        }

        const newPhase = await racePhase(
          agent.request("session/new", {
            cwd: deps.cwd ?? process.cwd(),
            mcpServers: [],
          }),
        );
        if (newPhase.type !== "value") {
          return await classifyFailure(newPhase, "session/new");
        }
        const newSession = newPhase.value;
        if (
          newSession === undefined ||
          newSession === null ||
          typeof newSession !== "object" ||
          typeof newSession.sessionId !== "string" ||
          newSession.sessionId === ""
        ) {
          return {
            status: "failed",
            failure: {
              kind: "error",
              message: `ACP harness ${commandLabel} returned an invalid session`,
            },
          };
        }
        sessionId = newSession.sessionId;
        if (aborted) {
          agent.notify("session/cancel", { sessionId }).catch(() => undefined);
          return cancelledOutcome();
        }

        const promptPhase = await racePhase(
          agent.request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: item.task }],
          }),
        );
        if (promptPhase.type !== "value") {
          return await classifyFailure(promptPhase, "session/prompt");
        }

        const response = promptPhase.value;
        const stopReason =
          response !== undefined &&
          response !== null &&
          typeof response === "object" &&
          typeof response.stopReason === "string"
            ? response.stopReason
            : undefined;
        switch (stopReason) {
          case "end_turn":
            return {
              status: "completed",
              report: { summary: accumulated, artifacts: [], errors: [] },
            };
          case "cancelled":
            return cancelledOutcome();
          case "max_turn_requests":
            return {
              status: "failed",
              failure: {
                kind: "turn_limit",
                message: "ACP session hit the turn limit (max_turn_requests)",
              },
            };
          case "refusal":
            return {
              status: "failed",
              failure: { kind: "error", message: "ACP session refused" },
            };
          default:
            return {
              status: "failed",
              failure: {
                kind: "error",
                message: `ACP session stopped with reason ${String(stopReason)}`,
              },
            };
        }
      } catch (error) {
        if (exitCode !== undefined) {
          return aborted ? cancelledOutcome() : abnormalExitOutcome(exitCode);
        }
        if (aborted) {
          return cancelledOutcome();
        }
        return {
          status: "failed",
          failure: { kind: "error", message: errorMessage(error) },
        };
      } finally {
        context.signal.removeEventListener("abort", onAbort);
        try {
          connection?.close();
        } catch {
          // Connection may already be closed.
        }
        try {
          proc.stdin.end();
        } catch {
          // stdin may already be closed
        }
        await terminate();
      }
    },
  };

  return runner;
}
