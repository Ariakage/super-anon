#!/usr/bin/env bun
import { runChannels } from "./channels/index.ts";
import { runCli } from "./cli/index.ts";
import { runServe } from "./server/index.ts";
import { runTui } from "./tui/index.tsx";

const USAGE = `Usage: anon <command> [options]

Commands:
  (no arguments)  Open the interactive TUI
  serve      Start the resident local service
  channels   Run configured chat channel adapters
  --help     Show this help
`;

export interface MainDeps {
  runTui?: () => Promise<number>;
  runChannels?: () => Promise<number>;
}

/**
 * The `anon` entry point (0013): no arguments opens the TUI, `serve` is
 * handed to src/server/, and every other command runs as a client
 * through src/cli/.
 */
export async function main(
  argv: readonly string[],
  deps: MainDeps = {},
): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined) {
    await (deps.runTui ?? runTui)();
    return 0;
  }
  if (command === "--help" || command === "-h" || command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (command === "serve") {
    await runServe(rest);
  } else if (command === "channels") {
    await (deps.runChannels ?? runChannels)();
  } else {
    await runCli([command, ...rest]);
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
