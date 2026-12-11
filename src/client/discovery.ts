import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Local discovery of a running `anon serve` (0012): the service writes a
 * user-only state file (`0600`) with pid/port/token so same-user clients
 * on this machine can connect without configuration. This module is
 * Bun/Node-only and is deliberately NOT re-exported from the client
 * barrel (which must stay browser-usable); frontends import it directly.
 */
export interface DiscoveredServer {
  baseUrl: string;
  token: string;
  port: number;
  pid: number;
}

export interface DiscoverServerOptions {
  stateFilePath?: string;
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  isPidAlive?: (pid: number) => boolean;
}

/** `$XDG_CONFIG_HOME/anon/server.json`, else `~/.config/anon/server.json`. */
export function defaultServerStateFilePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const xdg = env["XDG_CONFIG_HOME"];
  const configHome =
    xdg !== undefined && xdg.trim().length > 0 ? xdg : join(home, ".config");
  return join(configHome, "anon", "server.json");
}

export function isPidAlive(pid: number): boolean {
  if (typeof process === "undefined" || typeof process.kill !== "function") {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    return code === "EPERM";
  }
}

/**
 * Find a running local service from its state file. Returns null when the
 * file is missing/unparseable, lacks a usable port/token, or its pid is
 * not alive — callers treat null as "no server" (and may start one).
 */
export async function discoverServer(
  options: DiscoverServerOptions = {},
): Promise<DiscoveredServer | null> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const path = options.stateFilePath ?? defaultServerStateFilePath(env, home);

  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const pid = record["pid"];
  const port = record["port"];
  const token = record["token"];
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  if (typeof token !== "string" || token.trim().length === 0) {
    return null;
  }
  const alive = options.isPidAlive ?? isPidAlive;
  if (!alive(pid)) {
    return null;
  }
  return { baseUrl: `http://127.0.0.1:${port}`, token, port, pid };
}
