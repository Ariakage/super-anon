import { createInterface } from "node:readline";

/**
 * Minimal ACP agent double over newline-delimited JSON-RPC on
 * stdin/stdout (plain JSON-RPC, no SDK). Behaviour for
 * `session/prompt` is selected with FAKE_ACP_MODE:
 * default, "permission", "exit", "tool", or "hang".
 */

type JsonObject = Record<string, unknown>;

const MODE = process.env["FAKE_ACP_MODE"] ?? "default";
const SESSION_ID = "fake-session";

function send(message: JsonObject): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id: unknown, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}

function notifyUpdate(update: JsonObject): void {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: SESSION_ID, update },
  });
}

function textChunk(text: string): void {
  notifyUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
}

let permissionResolve: ((outcome: unknown) => void) | undefined;

async function handlePrompt(id: unknown): Promise<void> {
  if (MODE === "exit") {
    process.exit(3);
  }
  if (MODE === "hang") {
    return;
  }
  if (MODE === "permission") {
    const outcome = await new Promise<unknown>((resolve) => {
      permissionResolve = resolve;
    });
    const result = outcome as JsonObject | undefined;
    const inner = result?.["outcome"] as JsonObject | undefined;
    if (inner?.["outcome"] === "selected") {
      textChunk("done");
      respond(id, { stopReason: "end_turn" });
    } else {
      respond(id, { stopReason: "cancelled" });
    }
    return;
  }
  if (MODE === "tool") {
    notifyUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc1",
      title: "Reading file",
    });
    textChunk("ok");
    respond(id, { stopReason: "end_turn" });
    return;
  }
  textChunk("hello ");
  textChunk("from fake");
  respond(id, { stopReason: "end_turn" });
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line: string) => {
  if (line.trim() === "") {
    return;
  }
  let message: JsonObject;
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    message = parsed as JsonObject;
  } catch {
    return;
  }

  const id = message["id"];
  const method = message["method"];

  // A response to our permission request arrives without a method.
  if (method === undefined && id === 99) {
    permissionResolve?.(message["result"]);
    permissionResolve = undefined;
    return;
  }
  // Notifications (no id) are ignored, including session/cancel.
  if (method === undefined || id === undefined) {
    return;
  }

  const params = message["params"] as JsonObject | undefined;
  switch (method) {
    case "initialize": {
      const protocolVersion =
        typeof params?.["protocolVersion"] === "number"
          ? params["protocolVersion"]
          : 1;
      respond(id, {
        protocolVersion,
        agentCapabilities: {},
        serverInfo: { name: "fake-acp", version: "0" },
        agentInfo: { name: "fake-acp", version: "0" },
      });
      return;
    }
    case "session/new": {
      respond(id, { sessionId: SESSION_ID });
      return;
    }
    case "session/prompt": {
      if (MODE === "permission") {
        send({
          jsonrpc: "2.0",
          id: 99,
          method: "session/request_permission",
          params: {
            sessionId: SESSION_ID,
            toolCall: { toolCallId: "t1", title: "Run echo" },
            options: [
              { optionId: "allow", kind: "allow_once", name: "Allow once" },
              { optionId: "reject", kind: "reject_once", name: "Reject" },
            ],
          },
        });
      }
      void handlePrompt(id).catch(() => undefined);
      return;
    }
    default: {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `unknown method ${String(method)}` },
      });
      return;
    }
  }
});
