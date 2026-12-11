import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  MemoryHooks,
  MemoryScope,
} from "../router/memory-hooks.ts";
import type {
  MemoryRecord,
  MemoryStoreOptions,
  RecordResult,
} from "./types.ts";

export interface MemoryStore {
  record(entry: {
    scope?: MemoryScope;
    sessionId: string;
    role: "user" | "assistant";
    content: string;
  }): RecordResult;
  recall(query: string, scope?: MemoryScope): string[];
  list(scope?: MemoryScope, limit?: number): MemoryRecord[];
  /** Render all memories (optionally one scope) as Markdown for model/human reading. */
  exportMarkdown(scope?: MemoryScope): string;
  /** Deletes by the record `uid` returned from `record()`. */
  delete(id: string): boolean;
  close(): void;
}

const SUPPORTED_SCHEMA_VERSION = 1;
const MAX_CONTENT_CHARS = 4000;
const TRUNCATED_MARKER = "…[truncated]";
const MAX_RECALL_ENTRIES = 5;
const MAX_RECALL_CONTENT_CHARS = 1500;
const LOCAL_SCOPE: MemoryScope = { kind: "local", id: "local" };
const SHARED_SCOPE: MemoryScope = { kind: "shared", id: "shared" };

const MEMORY_COLUMNS =
  "rowid, uid, scope_kind, scope_id, session_id, role, content, created_at, updated_at, last_accessed_at, access_count";

const SCHEMA_SQL = `
CREATE TABLE memories (
  uid TEXT UNIQUE NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  session_id TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_accessed_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_memories_scope ON memories(scope_kind, scope_id);
CREATE INDEX idx_memories_created_at ON memories(created_at);
CREATE VIRTUAL TABLE memories_fts USING fts5(mem_rowid UNINDEXED, content, tokenize = 'porter unicode61');
`;

/**
 * Credential-shaped patterns. A match refuses the whole entry: partial
 * redaction could leave a usable fragment behind. These patterns are
 * deliberately conservative (refusal is cheap; a stored secret is not).
 * None of them are global regexes, so repeated tests are stateless.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\bBearer\s+\S{8,}/i,
  /sk-\S{8,}/,
  /AIza\S{8,}/,
  /gh[pousr]_\S{8,}/,
  /xox[baprs]-\S{8,}/,
  /\b(?:api[\s_-]?key|access[\s_-]?token|secret|password|passwd)["']?\s*[:=]\s*["']?\S+/i,
];

interface MemoryRow {
  rowid: number;
  uid: string;
  scope_kind: string;
  scope_id: string;
  session_id: string | null;
  role: string;
  content: string;
  created_at: string;
  updated_at: string;
  last_accessed_at: string | null;
  access_count: number;
}

function isSecretShaped(content: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(content));
}

function validateScope(scope: unknown): MemoryScope {
  if (scope === null || typeof scope !== "object") {
    throw new TypeError("memory scope must be an object with kind and id");
  }
  const candidate = scope as { kind?: unknown; id?: unknown };
  const { kind, id } = candidate;
  if (
    kind !== "local" &&
    kind !== "chat" &&
    kind !== "user" &&
    kind !== "session" &&
    kind !== "shared"
  ) {
    throw new TypeError(
      "memory scope kind must be one of local, chat, user, session, shared",
    );
  }
  if (typeof id !== "string" || id.trim() === "") {
    throw new TypeError("memory scope id must be a non-empty string");
  }
  return { kind, id };
}

function resolveRecordScope(scope: MemoryScope | undefined): MemoryScope {
  if (scope === undefined) {
    return { ...LOCAL_SCOPE };
  }
  return validateScope(scope);
}

function sameScope(a: MemoryScope, b: MemoryScope): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function toMemoryRecord(row: MemoryRow): MemoryRecord {
  if (row.role !== "user" && row.role !== "assistant") {
    throw new Error("memory db contains a row with an invalid role");
  }
  return {
    id: row.uid,
    scopeKind: row.scope_kind,
    scopeId: row.scope_id,
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    role: row.role,
    content: row.content,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_accessed_at !== null
      ? { lastAccessedAt: row.last_accessed_at }
      : {}),
    accessCount: Number(row.access_count),
  };
}

/**
 * Opens (creating and migrating when needed) the memory database at
 * `path`. `:memory:` works for tests. File databases get their parent
 * directory created and run in WAL mode; the schema version is tracked
 * with `PRAGMA user_version` (0 migrates to 1, anything newer throws).
 */
export function openMemoryStore(
  path: string,
  options?: MemoryStoreOptions,
): MemoryStore {
  if (typeof path !== "string" || path.trim() === "") {
    throw new TypeError("memory db path must be a non-empty string");
  }
  if (options?.now !== undefined && typeof options.now !== "function") {
    throw new TypeError("memory store now option must be a function");
  }
  const isMemory = path === ":memory:";
  if (!isMemory) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path);
  try {
    const versionRow = db
      .query<{ user_version: number }, []>("PRAGMA user_version")
      .get();
    const version = Number(versionRow?.user_version ?? 0);
    if (version > SUPPORTED_SCHEMA_VERSION) {
      throw new Error(
        `memory db schema version ${version} is newer than supported ${SUPPORTED_SCHEMA_VERSION}`,
      );
    }
    if (version === 0) {
      db.transaction(() => {
        db.run(SCHEMA_SQL);
      })();
      db.run(`PRAGMA user_version = ${SUPPORTED_SCHEMA_VERSION}`);
    } else if (version !== SUPPORTED_SCHEMA_VERSION) {
      throw new Error(`memory db schema version ${version} is not supported`);
    }
    if (!isMemory) {
      db.run("PRAGMA journal_mode = WAL");
    }
  } catch (error) {
    try {
      db.close();
    } catch {
      // The original open error is the one to surface.
    }
    throw error;
  }
  return new SqliteMemoryStore(db, options?.now ?? (() => new Date()));
}

class SqliteMemoryStore implements MemoryStore {
  readonly #db: Database;
  readonly #now: () => Date;
  #closed = false;

  constructor(db: Database, now: () => Date) {
    this.#db = db;
    this.#now = now;
  }

  record(entry: {
    scope?: MemoryScope;
    sessionId: string;
    role: "user" | "assistant";
    content: string;
  }): RecordResult {
    this.#assertOpen();
    if (entry === null || typeof entry !== "object") {
      throw new TypeError("memory record entry must be an object");
    }
    const scope = resolveRecordScope(entry.scope);
    if (typeof entry.sessionId !== "string") {
      throw new TypeError("memory record sessionId must be a string");
    }
    if (entry.role !== "user" && entry.role !== "assistant") {
      throw new TypeError('memory record role must be "user" or "assistant"');
    }
    if (typeof entry.content !== "string") {
      throw new TypeError("memory record content must be a string");
    }
    if (entry.content.trim() === "") {
      return { recorded: false, reason: "empty" };
    }
    if (isSecretShaped(entry.content)) {
      // Refuse silently: the content is never logged or put in an error.
      return { recorded: false, reason: "secret-shaped" };
    }
    const storedContent =
      entry.content.length > MAX_CONTENT_CHARS
        ? entry.content.slice(0, MAX_CONTENT_CHARS) + TRUNCATED_MARKER
        : entry.content;
    const timestamp = this.#nowIso();
    const uid = crypto.randomUUID();
    this.#db.transaction(() => {
      const inserted = this.#db
        .query<unknown, [string, string, string, string, string, string, string, string]>(
          `INSERT INTO memories (uid, scope_kind, scope_id, session_id, role, content, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          uid,
          scope.kind,
          scope.id,
          entry.sessionId,
          entry.role,
          storedContent,
          timestamp,
          timestamp,
        );
      this.#db
        .query<unknown, [number, string]>(
          "INSERT INTO memories_fts (mem_rowid, content) VALUES (?, ?)",
        )
        .run(Number(inserted.lastInsertRowid), storedContent);
    })();
    return { recorded: true, id: uid };
  }

  recall(query: string, scope?: MemoryScope): string[] {
    this.#assertOpen();
    if (typeof query !== "string") {
      throw new TypeError("memory recall query must be a string");
    }
    const scopes: MemoryScope[] = [];
    if (scope !== undefined) {
      scopes.push(validateScope(scope));
    }
    // Cross-session/cross-channel tier: facts shared from DMs (mirrored
    // by the hooks) or explicitly remembered with share=true are found
    // from any scope. Group (`chat`) content is never promoted here.
    if (!scopes.some((candidate) => sameScope(candidate, SHARED_SCOPE))) {
      scopes.push({ ...SHARED_SCOPE });
    }
    if (!scopes.some((candidate) => sameScope(candidate, LOCAL_SCOPE))) {
      scopes.push({ ...LOCAL_SCOPE });
    }

    const terms = recallTerms(query);
    if (terms.length === 0) {
      return [];
    }
    // Terms come from a fixed character class (letters, numbers,
    // underscore), so quoting each one builds a safe MATCH expression.
    // The raw query is never interpolated into SQL.
    const match = terms.map((term) => `"${term}"`).join(" OR ");

    const merged: MemoryRow[] = [];
    for (const candidate of scopes) {
      let rows: MemoryRow[];
      try {
        rows = this.#db
          .query<MemoryRow, [string, string, string]>(
            `SELECT m.rowid AS rowid, m.uid AS uid, m.scope_kind AS scope_kind,
                    m.scope_id AS scope_id, m.session_id AS session_id,
                    m.role AS role, m.content AS content,
                    m.created_at AS created_at, m.updated_at AS updated_at,
                    m.last_accessed_at AS last_accessed_at,
                    m.access_count AS access_count,
                    bm25(memories_fts) AS rank
             FROM memories_fts f
             JOIN memories m ON m.rowid = f.mem_rowid
             WHERE f.memories_fts MATCH ?
               AND m.scope_kind = ? AND m.scope_id = ?
             ORDER BY rank ASC, m.created_at DESC
             LIMIT 5`,
          )
          .all(match, candidate.kind, candidate.id);
      } catch (error) {
        // A MATCH that FTS5 itself rejects (for example a term that
        // tokenizes to nothing) contributes no rows instead of
        // throwing: hostile input must not break or widen the search.
        // Other errors (a broken database, for instance) propagate.
        if (error instanceof Error && /fts5/i.test(error.message)) {
          rows = [];
        } else {
          throw error;
        }
      }
      merged.push(...rows);
    }

    const lines: string[] = [];
    const returned: MemoryRow[] = [];
    let totalContentChars = 0;
    for (const row of merged) {
      if (lines.length >= MAX_RECALL_ENTRIES) {
        break;
      }
      const remaining = MAX_RECALL_CONTENT_CHARS - totalContentChars;
      if (remaining <= 0) {
        break;
      }
      let content = row.content;
      if (content.length > remaining) {
        if (remaining <= TRUNCATED_MARKER.length) {
          break;
        }
        content =
          content.slice(0, remaining - TRUNCATED_MARKER.length) + TRUNCATED_MARKER;
      }
      const line = `[${row.scope_kind}:${row.scope_id} ${row.created_at.slice(0, 10)}] ${content}`;
      lines.push(line);
      returned.push(row);
      totalContentChars += content.length;
    }

    if (returned.length > 0) {
      const accessedAt = this.#nowIso();
      this.#db.transaction(() => {
        const update = this.#db.query<unknown, [string, string]>(
          `UPDATE memories
           SET last_accessed_at = ?, access_count = access_count + 1
           WHERE uid = ?`,
        );
        for (const row of returned) {
          update.run(accessedAt, row.uid);
        }
      })();
    }
    return lines;
  }

  list(scope?: MemoryScope, limit = 100): MemoryRecord[] {
    this.#assertOpen();
    if (!Number.isInteger(limit) || limit < 0) {
      throw new TypeError("memory list limit must be a non-negative integer");
    }
    if (limit === 0) {
      return [];
    }
    let rows: MemoryRow[];
    if (scope !== undefined) {
      const validated = validateScope(scope);
      rows = this.#db
        .query<MemoryRow, [string, string, number]>(
          `SELECT ${MEMORY_COLUMNS} FROM memories
           WHERE scope_kind = ? AND scope_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(validated.kind, validated.id, limit);
    } else {
      rows = this.#db
        .query<MemoryRow, [number]>(
          `SELECT ${MEMORY_COLUMNS} FROM memories
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(limit);
    }
    return rows.map(toMemoryRecord);
  }

  exportMarkdown(scope?: MemoryScope): string {
    this.#assertOpen();
    return formatMemoriesMarkdown(this.list(scope, 100_000), this.#nowIso());
  }

  delete(id: string): boolean {
    this.#assertOpen();
    if (typeof id !== "string") {
      throw new TypeError("memory id must be a string");
    }
    const remove = this.#db.transaction((): boolean => {
      const found = this.#db
        .query<{ rowid: number }, [string]>(
          "SELECT rowid FROM memories WHERE uid = ?",
        )
        .get(id);
      if (found === null) {
        return false;
      }
      this.#db
        .query<unknown, [number]>("DELETE FROM memories_fts WHERE mem_rowid = ?")
        .run(Number(found.rowid));
      const deleted = this.#db
        .query<unknown, [string]>("DELETE FROM memories WHERE uid = ?")
        .run(id);
      return deleted.changes > 0;
    });
    return remove();
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#db.close();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error("memory store is closed");
    }
  }

  #nowIso(): string {
    const value = this.#now();
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
      throw new TypeError("memory store now() must return a valid Date");
    }
    return value.toISOString();
  }
}

/**
 * Render memory records as a Markdown document grouped by scope, oldest
 * first within each group — the format models read well (headings +
 * bullets) and humans can audit or edit.
 */
export function formatMemoriesMarkdown(
  records: readonly MemoryRecord[],
  exportedAtIso: string,
): string {
  const lines: string[] = [
    "# Long-term memory",
    "",
    `Exported ${exportedAtIso} · ${records.length} ${records.length === 1 ? "entry" : "entries"}`,
    "",
  ];
  if (records.length === 0) {
    lines.push("No memories recorded yet.", "");
    return lines.join("\n");
  }
  const groups = new Map<string, MemoryRecord[]>();
  for (const record of records) {
    const key = `${record.scopeKind}:${record.scopeId}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [record]);
    } else {
      group.push(record);
    }
  }
  for (const [scopeKey, group] of groups) {
    lines.push(`## ${scopeKey}`, "");
    for (const record of [...group].reverse()) {
      const body = record.content
        .split("\n")
        .map((line, index) => (index === 0 ? line : `  ${line}`))
        .join("\n");
      lines.push(`- [${record.createdAt.slice(0, 10)}] (${record.role}) ${body}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function recallTerms(query: string): string[] {
  const matches = query.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const matchTerm of matches) {
    if (seen.has(matchTerm)) {
      continue;
    }
    seen.add(matchTerm);
    terms.push(matchTerm);
    if (terms.length >= 8) {
      break;
    }
  }
  return terms;
}

/**
 * Adapts a {@link MemoryStore} to the Router's {@link MemoryHooks}.
 * Recall delegates with the context scope; record delegates with the
 * entry scope. A refused record (empty or secret-shaped) is silent to
 * the loop by design: the hooks contract returns no result.
 */
export function createMemoryHooks(store: MemoryStore): MemoryHooks {
  if (
    store === null ||
    (typeof store !== "object" && typeof store !== "function") ||
    typeof store.record !== "function" ||
    typeof store.recall !== "function"
  ) {
    throw new TypeError("createMemoryHooks requires a memory store");
  }
  return {
    recall(query: string, context) {
      return store.recall(query, context.scope);
    },
    record(entry) {
      const result = store.record({
        sessionId: entry.sessionId,
        role: entry.role,
        content: entry.content,
        ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
      });
      // DM (`user`-scoped) facts are mirrored into the shared tier so
      // they can be recalled from other sessions/channels; group
      // (`chat`-scoped) content stays isolated by design.
      if (result.recorded && entry.scope?.kind === "user") {
        store.record({
          scope: { ...SHARED_SCOPE },
          sessionId: entry.sessionId,
          role: entry.role,
          content: entry.content,
        });
      }
    },
  };
}

/**
 * The default database location (0016): `$XDG_DATA_HOME/anon/anon.db`
 * when the variable is set and non-empty after trimming, otherwise
 * `~/.local/share/anon/anon.db`.
 */
export function defaultMemoryDbPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const xdgDataHome = env?.XDG_DATA_HOME?.trim() ?? "";
  if (xdgDataHome !== "") {
    return join(xdgDataHome, "anon", "anon.db");
  }
  return join(home, ".local", "share", "anon", "anon.db");
}
