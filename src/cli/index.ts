/**
 * Runs one-shot CLI commands as a client of the local service (0006).
 * The CLI itself lands in V1-05.
 */
export async function runCli(_args: readonly string[]): Promise<never> {
  throw new Error("`anon` CLI commands are not implemented yet (V1-05)");
}
