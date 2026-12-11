import { writeFile } from "node:fs/promises";
import type {
  MemoryRecordWire,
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
import { createDefaultClient, ensureServer } from "./service.ts";
import type { DiscoveredServer } from "./service.ts";

export { ensureServer, createDefaultClient } from "./service.ts";
export type { DiscoveredServer, EnsureServerDeps } from "./service.ts";

export const USAGE = `Usage: anon <command> [options]

Commands:
  run <prompt...>      Start a session, send a prompt, stream the answer
  send <sessionId> <prompt...>  Send a prompt to an existing session
  sessions             List sessions
  status <sessionId>   Show session state
  cancel <sessionId>   Cancel the active run in a session
  memory list [--scope kind:id]   List long-term memories
  memory export [file] [--scope kind:id]   Export long-term memories as Markdown
  memory delete <id>   Delete a long-term memory
  serve                Start the resident local service (handled by the entry point)
`;

/**
 * The subset of the session client the CLI needs. `SessionClient`
 * (src/client/) satisfies this interface structurally, and tests inject a
 * fake with the same shape so no real sockets are needed.
 */
export interface CliSessionClient {
  createSession(
    request?: CreateSessionRequest,
  ): Promise<CreateSessionResponse>;
  listSessions(): Promise<ListSessionsResponse>;
  sendMessage(
    sessionId: string,
    request: SendMessageRequest,
    options?: { signal?: AbortSignal },
  ): Promise<SendMessageResponse>;
  cancelSession(sessionId: string): Promise<CancelSessionResponse>;
  getSessionState(sessionId: string): Promise<GetSessionStateResponse>;
  subscribeEvents(
    sessionId: string,
    onEvent: (event: ProtocolEvent) => void,
    options?: SubscribeEventsOptions,
  ): SessionEventSubscription;
  listMemory(
    scope?: { kind: string; id: string },
  ): Promise<{ memories: readonly MemoryRecordWire[] }>;
  deleteMemory(id: string): Promise<{ deleted: boolean }>;
  exportMemoryMarkdown(scope?: { kind: string; id: string }): Promise<string>;
}

/** Injectable dependencies for {@link runCli}; all default to real behavior. */
export interface CliDeps {
  /** Discovery used by the default server-ensuring path. */
  discover?: () => Promise<DiscoveredServer | null>;
  /** Ensure a running server; defaults to `ensureServer` from ./service.ts. */
  ensureServer?: () => Promise<DiscoveredServer>;
  /** Build a client for a discovered server; defaults to `SessionClient`. */
  createClient?: (server: DiscoveredServer) => CliSessionClient;
  /** Sink for normal output; defaults to `process.stdout.write`. */
  stdout?: (text: string) => void;
  /** Sink for status lines; defaults to `process.stderr.write`. */
  stderr?: (text: string) => void;
  /** Clock used as a fallback for unparsable event timestamps. */
  now?: () => Date;
  /** Abort signal forwarded to `sendMessage`. */
  signal?: AbortSignal;
}

interface TrackedWorker {
  originMs: number;
  model: string;
}

function formatElapsed(elapsedMs: number): string {
  return `${(Math.max(0, elapsedMs) / 1000).toFixed(1)}s`;
}

function parseTimestampMs(value: string, deps: CliDeps): number {
  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed)) {
    return parsed;
  }
  return (deps.now?.() ?? new Date()).getTime();
}

function workerLine(
  workItemId: string,
  state: string,
  model: string,
  elapsedMs: number,
): string {
  return `[worker ${workItemId.slice(0, 8)}] ${state} model=${model} elapsed=${formatElapsed(elapsedMs)}\n`;
}

function truncateMemoryContent(content: string, maxChars: number): string {
  return content.length > maxChars ? content.slice(0, maxChars) : content;
}

interface ParsedMemoryArgs {
  scope?: { kind: string; id: string };
  positional: string[];
}

function parseMemoryScope(value: string): { kind: string; id: string } {
  const separator = value.indexOf(":");
  if (separator <= 0 || separator >= value.length - 1) {
    throw new Error(`invalid --scope "${value}": expected <kind:id>\n${USAGE}`);
  }
  return { kind: value.slice(0, separator), id: value.slice(separator + 1) };
}

function parseMemoryArgs(
  args: readonly string[],
  commandLabel: string,
): ParsedMemoryArgs {
  let scope: { kind: string; id: string } | undefined;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--scope") {
      const value = args[index + 1];
      if (value === undefined) {
        throw new Error(
          `anon ${commandLabel} --scope requires a <kind:id> value\n${USAGE}`,
        );
      }
      index += 1;
      scope = parseMemoryScope(value);
    } else if (arg.startsWith("--scope=")) {
      scope = parseMemoryScope(arg.slice("--scope=".length));
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown flag "${arg}"\n${USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  return scope !== undefined ? { scope, positional } : { positional };
}

async function resolveClient(deps: CliDeps): Promise<CliSessionClient> {
  const server =
    deps.ensureServer !== undefined
      ? await deps.ensureServer()
      : await ensureServer(
          deps.discover !== undefined ? { discover: deps.discover } : {},
        );
  return deps.createClient !== undefined
    ? deps.createClient(server)
    : createDefaultClient(server);
}

/**
 * Send a prompt to a session and render its event stream: streamed answer
 * text to stdout, worker/model/router status lines to stderr.
 */
async function runInSession(
  client: CliSessionClient,
  sessionId: string,
  prompt: string,
  deps: CliDeps,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): Promise<void> {
  const workers = new Map<string, TrackedWorker>();
  const runState: { completed: boolean; finishReason: string | undefined } = {
    completed: false,
    finishReason: undefined,
  };
  let streamed = false;
  let lastChar = "";

  const handleEvent = (event: ProtocolEvent): void => {
    switch (event.type) {
      case "assistant.delta": {
        stdout(event.text);
        if (event.text.length > 0) {
          streamed = true;
          lastChar = event.text.slice(-1);
        }
        break;
      }
      case "assistant.completed": {
        runState.completed = true;
        runState.finishReason = event.finishReason;
        break;
      }
      case "worker.queued": {
        const originMs = parseTimestampMs(event.timestamp, deps);
        const model = event.modelId ?? event.worker.harness ?? "-";
        workers.set(event.workItemId, { originMs, model });
        const elapsedMs = parseTimestampMs(event.timestamp, deps) - originMs;
        stderr(workerLine(event.workItemId, "queued", model, elapsedMs));
        break;
      }
      case "worker.started": {
        const originMs = parseTimestampMs(event.startedAt, deps);
        const model = event.modelId ?? event.worker.harness ?? "-";
        workers.set(event.workItemId, { originMs, model });
        const elapsedMs = parseTimestampMs(event.timestamp, deps) - originMs;
        stderr(workerLine(event.workItemId, "running", model, elapsedMs));
        break;
      }
      case "worker.output": {
        const tracked = workers.get(event.workItemId);
        const elapsedMs =
          parseTimestampMs(event.timestamp, deps) -
          (tracked?.originMs ?? parseTimestampMs(event.timestamp, deps));
        stderr(
          workerLine(
            event.workItemId,
            "running",
            tracked?.model ?? "-",
            elapsedMs,
          ),
        );
        break;
      }
      case "worker.completed": {
        const tracked = workers.get(event.workItemId);
        const elapsedMs =
          parseTimestampMs(event.timestamp, deps) -
          (tracked?.originMs ?? parseTimestampMs(event.timestamp, deps));
        stderr(
          workerLine(event.workItemId, "done", tracked?.model ?? "-", elapsedMs),
        );
        break;
      }
      case "worker.failed": {
        const tracked = workers.get(event.workItemId);
        const elapsedMs =
          parseTimestampMs(event.timestamp, deps) -
          (tracked?.originMs ?? parseTimestampMs(event.timestamp, deps));
        stderr(
          workerLine(
            event.workItemId,
            "failed",
            tracked?.model ?? "-",
            elapsedMs,
          ),
        );
        break;
      }
      case "worker.timed_out": {
        const tracked = workers.get(event.workItemId);
        const elapsedMs =
          parseTimestampMs(event.timestamp, deps) -
          (tracked?.originMs ?? parseTimestampMs(event.timestamp, deps));
        stderr(
          workerLine(
            event.workItemId,
            "timed_out",
            tracked?.model ?? "-",
            elapsedMs,
          ),
        );
        break;
      }
      case "model.selection": {
        const { selection } = event;
        stderr(
          `[model] ${selection.taskType} -> ${selection.pick ?? "-"} (${selection.reasons.join("; ") || "no reasons"})\n`,
        );
        break;
      }
      case "router.decision": {
        stderr(`[router] ${event.decision.summary}\n`);
        break;
      }
      case "session.created":
      case "session.closed": {
        break;
      }
    }
  };

  // Subscribe before sending, or early deltas would be missed.
  const subscription = client.subscribeEvents(sessionId, handleEvent);
  try {
    await client.sendMessage(
      sessionId,
      { content: prompt },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
  } catch (error) {
    try {
      await subscription.unsubscribe();
    } catch {
      // Preserve the send failure; an unsubscribe failure must not mask it.
    }
    throw error;
  }
  await subscription.unsubscribe();

  if (streamed && lastChar !== "\n") {
    stdout("\n");
  }
  if (!runState.completed) {
    throw new Error(`run did not complete (session ${sessionId})`);
  }
}

/**
 * Run one-shot `anon` commands as a client of the resident local service
 * (0006). Returns 0 on success and throws on failure (unknown command,
 * missing arguments, server errors, an incomplete run): the entry point
 * in src/main.ts reports throws with exit code 1 and ignores the numeric
 * return, so failures must not be encoded in the return value.
 */
export async function runCli(
  args: readonly string[],
  deps: CliDeps = {},
): Promise<number> {
  const stdout =
    deps.stdout ??
    ((text: string): void => {
      process.stdout.write(text);
    });
  const stderr =
    deps.stderr ??
    ((text: string): void => {
      process.stderr.write(text);
    });

  const [cmd, ...rest] = args;
  if (
    cmd === undefined ||
    cmd === "--help" ||
    cmd === "-h" ||
    cmd === "help"
  ) {
    stdout(USAGE);
    return 0;
  }

  switch (cmd) {
    case "run": {
      const prompt = rest.join(" ").trim();
      if (prompt.length === 0) {
        throw new Error("anon run requires a prompt");
      }
      const client = await resolveClient(deps);
      const created = await client.createSession();
      await runInSession(client, created.session.id, prompt, deps, stdout, stderr);
      return 0;
    }
    case "send": {
      const sessionId = rest[0];
      if (sessionId === undefined || sessionId.trim().length === 0) {
        throw new Error(`anon ${cmd} requires a session id`);
      }
      const prompt = rest.slice(1).join(" ").trim();
      if (prompt.length === 0) {
        throw new Error("anon send requires a prompt");
      }
      const client = await resolveClient(deps);
      await runInSession(client, sessionId, prompt, deps, stdout, stderr);
      return 0;
    }
    case "sessions": {
      const client = await resolveClient(deps);
      const response = await client.listSessions();
      if (response.sessions.length === 0) {
        stdout("no sessions\n");
      } else {
        for (const session of response.sessions) {
          stdout(
            `${session.id} ${session.status} ${session.title ?? "-"} ${session.updatedAt}\n`,
          );
        }
      }
      return 0;
    }
    case "status": {
      const sessionId = rest[0];
      if (sessionId === undefined || sessionId.trim().length === 0) {
        throw new Error(`anon ${cmd} requires a session id`);
      }
      const client = await resolveClient(deps);
      const state = await client.getSessionState(sessionId);
      stdout(`session: ${state.session.id}\n`);
      stdout(`status: ${state.session.status}\n`);
      stdout(`busy: ${state.busy}\n`);
      stdout(
        `active workers: ${state.activeWorkItemIds.join(", ") || "-"}\n`,
      );
      return 0;
    }
    case "cancel": {
      const sessionId = rest[0];
      if (sessionId === undefined || sessionId.trim().length === 0) {
        throw new Error(`anon ${cmd} requires a session id`);
      }
      const client = await resolveClient(deps);
      const response = await client.cancelSession(sessionId);
      stdout(response.cancelled ? "cancelled\n" : "not running\n");
      return 0;
    }
    case "memory": {
      const subcommand = rest[0];
      if (subcommand === "list") {
        const parsed = parseMemoryArgs(rest.slice(1), "memory list");
        if (parsed.positional.length > 0) {
          throw new Error(`anon memory list takes no arguments\n${USAGE}`);
        }
        const client = await resolveClient(deps);
        const response = await client.listMemory(parsed.scope);
        if (response.memories.length === 0) {
          stdout("no memories\n");
        } else {
          for (const memory of response.memories) {
            stdout(
              `${memory.id.slice(0, 8)} [${memory.scopeKind}:${memory.scopeId}] ${memory.createdAt.slice(0, 10)} (${memory.role}) ${truncateMemoryContent(memory.content, 80)}\n`,
            );
          }
        }
        return 0;
      }
      if (subcommand === "export") {
        const parsed = parseMemoryArgs(rest.slice(1), "memory export");
        if (parsed.positional.length > 1) {
          throw new Error(`anon memory export takes at most one file\n${USAGE}`);
        }
        const client = await resolveClient(deps);
        const markdown = await client.exportMemoryMarkdown(parsed.scope);
        const file = parsed.positional[0];
        if (file === undefined) {
          stdout(markdown);
        } else {
          await writeFile(file, markdown, "utf8");
          const bytes = new TextEncoder().encode(markdown).length;
          stdout(`wrote ${file} (${bytes} bytes)\n`);
        }
        return 0;
      }
      if (subcommand === "delete") {
        const id = rest[1];
        if (id === undefined || id.trim().length === 0) {
          throw new Error("anon memory delete requires an id");
        }
        if (id.startsWith("-")) {
          throw new Error(`unknown flag "${id}"\n${USAGE}`);
        }
        if (rest.length > 2) {
          throw new Error(`anon memory delete takes one id\n${USAGE}`);
        }
        const client = await resolveClient(deps);
        const response = await client.deleteMemory(id);
        stdout(response.deleted ? "deleted\n" : "not found\n");
        return 0;
      }
      throw new Error(
        subcommand === undefined
          ? `anon memory requires a subcommand (list, export, or delete)\n${USAGE}`
          : `unknown memory subcommand "${subcommand}"\n${USAGE}`,
      );
    }
    case "serve": {
      // The entry point (src/main.ts) hands `serve` to src/server/; the CLI
      // zone must not import the server zone (0013).
      throw new Error(
        "`serve` is handled by the entry point; run `anon serve` directly",
      );
    }
    default: {
      throw new Error(`unknown command "${cmd}"\n${USAGE}`);
    }
  }
}
