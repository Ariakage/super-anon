import { describe, expect, test } from "bun:test";
import { createAcpWorkerRunner } from "../src/runtime/acp/index.ts";
import type { WorkerWorkItem } from "../src/runtime/workers/index.ts";

/**
 * Live acceptance against real ACP harnesses (0002). Skipped unless
 * ANON_ACP_ACCEPTANCE=1 and the harness binary is installed; commands
 * can be overridden with ANON_ACP_CODEX_COMMAND /
 * ANON_ACP_GEMINI_COMMAND as JSON string arrays. Not part of the
 * default offline suite.
 */

const runAcceptance = process.env["ANON_ACP_ACCEPTANCE"] === "1";

function parseCommand(envName: string, fallback: readonly string[]): string[] {
  const raw = process.env[envName];
  if (raw === undefined || raw.trim() === "") {
    return [...fallback];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((entry) => typeof entry === "string" && entry !== "")
    ) {
      return [...parsed];
    }
  } catch {
    // Fall through to the default command.
  }
  return [...fallback];
}

const codexCommand = parseCommand("ANON_ACP_CODEX_COMMAND", ["codex-acp"]);
const geminiCommand = parseCommand("ANON_ACP_GEMINI_COMMAND", ["gemini", "--acp"]);
const agyCommand = parseCommand("ANON_ACP_AGY_COMMAND", ["agy", "acp"]);
const codexBinary = codexCommand[0];
const geminiBinary = geminiCommand[0];
const agyBinary = agyCommand[0];

function acceptanceItem(): WorkerWorkItem {
  return {
    id: "w-acceptance",
    title: "Acceptance probe",
    task: "Reply with the single word: ok",
    taskType: "general",
    kind: "acp",
    status: "queued",
  };
}

async function runProbe(runner: ReturnType<typeof createAcpWorkerRunner>) {
  const outcome = await runner.run(acceptanceItem(), {
    signal: AbortSignal.timeout(110_000),
    onOutput: () => undefined,
  });
  expect(outcome.status).toBe("completed");
  if (outcome.status === "completed") {
    expect(outcome.report.summary.trim()).not.toBe("");
  }
}

describe.skipIf(!runAcceptance || codexBinary === undefined || Bun.which(codexBinary) === null)(
  "codex-acp acceptance",
  () => {
    test(
      "codex-acp answers a prompt",
      async () => {
        await runProbe(createAcpWorkerRunner({ command: codexCommand }));
      },
      120_000,
    );
  },
);

describe.skipIf(!runAcceptance || geminiBinary === undefined || Bun.which(geminiBinary) === null)(
  "gemini --acp acceptance",
  () => {
    test(
      "gemini --acp answers a prompt",
      async () => {
        await runProbe(createAcpWorkerRunner({ command: geminiCommand }));
      },
      120_000,
    );
  },
);

// Antigravity CLI (`agy acp`): Google deprecated Gemini Code Assist OAuth
// for individuals in favor of the Antigravity suite; `agy acp` is the
// replacement ACP harness on such machines (verified 2026-12-11).
describe.skipIf(!runAcceptance || agyBinary === undefined || Bun.which(agyBinary) === null)(
  "antigravity-cli acceptance",
  () => {
    test(
      "agy acp answers a prompt",
      async () => {
        await runProbe(createAcpWorkerRunner({ command: agyCommand }));
      },
      120_000,
    );
  },
);
