import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * SQLite-backed channel state (0016): the chat -> session mapping, the
 * processed-message dedupe log, and a small kv table (for example the
 * Telegram polling offset). Lives in the shared `anon.db` file beside the
 * long-term memory store.
 *
 * `defaultAnonDbPath` is intentionally duplicated from the memory task's
 * helper: the channels zone may not import `src/runtime/`.
 */
export function defaultAnonDbPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const xdg = env["XDG_DATA_HOME"];
  if (xdg !== undefined && xdg.trim().length > 0) {
    return join(xdg, "anon", "anon.db");
  }
  return join(home, ".local", "share", "anon", "anon.db");
}

export interface ChannelStore {
  getSession(chatKey: string): string | undefined;
  setSession(chatKey: string, sessionId: string): void;
  deleteSession(chatKey: string): boolean;
  hasProcessed(platform: string, messageId: string): boolean;
  markProcessed(platform: string, messageId: string): void;
  getKv(key: string): string | undefined;
  setKv(key: string, value: string): void;
  close(): void;
}

const PROCESSING_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface SessionRow {
  session_id: string;
}

interface KvRow {
  value: string;
}

interface CountRow {
  n: number;
}

export function openChannelStore(path: string): ChannelStore {
  const isMemory = path === ":memory:" || path.length === 0;
  if (!isMemory) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path);
  if (!isMemory) {
    db.run("PRAGMA journal_mode = WAL");
  }
  db.run(
    "CREATE TABLE IF NOT EXISTS channel_sessions (chat_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, updated_at TEXT NOT NULL)",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS processed_messages (platform TEXT NOT NULL, message_id TEXT NOT NULL, processed_at TEXT NOT NULL, PRIMARY KEY (platform, message_id))",
  );
  db.run(
    "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );

  const cutoff = new Date(Date.now() - PROCESSING_RETENTION_MS).toISOString();
  db.run("DELETE FROM processed_messages WHERE processed_at < ?", [cutoff]);

  const getSessionStmt = db.query<SessionRow, [string]>(
    "SELECT session_id FROM channel_sessions WHERE chat_key = ?",
  );
  const getKvStmt = db.query<KvRow, [string]>(
    "SELECT value FROM kv WHERE key = ?",
  );
  const hasProcessedStmt = db.query<CountRow, [string, string]>(
    "SELECT COUNT(*) AS n FROM processed_messages WHERE platform = ? AND message_id = ?",
  );

  let closed = false;

  return {
    getSession(chatKey: string): string | undefined {
      const row = getSessionStmt.get(chatKey);
      return row !== null && typeof row.session_id === "string"
        ? row.session_id
        : undefined;
    },
    setSession(chatKey: string, sessionId: string): void {
      const now = new Date().toISOString();
      db.run(
        "INSERT INTO channel_sessions (chat_key, session_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(chat_key) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at",
        [chatKey, sessionId, now],
      );
    },
    deleteSession(chatKey: string): boolean {
      const result = db.run(
        "DELETE FROM channel_sessions WHERE chat_key = ?",
        [chatKey],
      );
      return result.changes > 0;
    },
    hasProcessed(platform: string, messageId: string): boolean {
      const row = hasProcessedStmt.get(platform, messageId);
      return row !== null && typeof row.n === "number" && row.n > 0;
    },
    markProcessed(platform: string, messageId: string): void {
      const now = new Date().toISOString();
      db.run(
        "INSERT OR IGNORE INTO processed_messages (platform, message_id, processed_at) VALUES (?, ?, ?)",
        [platform, messageId, now],
      );
    },
    getKv(key: string): string | undefined {
      const row = getKvStmt.get(key);
      return row !== null && typeof row.value === "string"
        ? row.value
        : undefined;
    },
    setKv(key: string, value: string): void {
      db.run(
        "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
      );
    },
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      db.close();
    },
  };
}
