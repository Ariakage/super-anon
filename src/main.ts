#!/usr/bin/env bun
import { runCli } from "./cli/index.ts";
import { runServe } from "./server/index.ts";

const USAGE = `Usage: anon <command> [options]

Commands:
  serve      Start the resident local service
  --help     Show this help
`;

/**
 * The `anon` entry point (0013): `serve` is handed to src/server/;
 * every other command runs as a client through src/cli/.
 */
export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (
    command === undefined ||
    command === "--help" ||
    command === "-h" ||
    command === "help"
  ) {
    console.log(USAGE);
    return 0;
  }
  if (command === "serve") {
    await runServe(rest);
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
