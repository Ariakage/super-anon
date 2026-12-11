# V2 long-term memory plan

Status: plan (2026-12-11), not implemented. Builds on
[0007](../decisions/0007-shared-long-term-memory.md) and the hooks
defined in V1-12 (`MemoryHooks.recall/record`, already called by the
Router loop; recall results today would arrive as a `Recalled memory:`
system message before the first turn).

## Goal and non-goals

- Goal: memory that persists across sessions, is shared across surfaces
  on this machine, and is recalled on demand into the Router's context.
- Non-goals for the first release: embeddings/vector search, automatic
  summarization by a model, cross-device sync, and shared memory
  between different people (see scope rules — that is a privacy
  decision, not a default).

## Storage: one SQLite file via `bun:sqlite`

- A single database, `anon.db`, opened by the resident service (the
  single-instance rule in 0012 means exactly one writer).
- Location: XDG data dir — `$XDG_DATA_HOME/anon/anon.db`, falling back to
  `~/.local/share/anon/anon.db`. (Config files stay in
  `~/.config/anon/`; memory is data, not configuration. The exact path
  is an open decision below.)
- `PRAGMA user_version = 1` for schema versioning; WAL journal mode.
- Why SQLite over JSON/JSONL files: indexed FTS5 recall without scanning
  everything, atomic writes, and zero new dependencies (`bun:sqlite` is
  built in). Why not embeddings yet: keyword recall covers names,
  projects, and preferences — the common recall cases — without an
  embedding model, cost, or a second service to operate.

Schema (phase 1):

```sql
CREATE TABLE memories (
  id          TEXT PRIMARY KEY,
  scope_kind  TEXT NOT NULL,          -- 'local' | 'chat' | 'user' | 'session'
  scope_id    TEXT NOT NULL,          -- e.g. 'telegram:12345' or 'local'
  session_id  TEXT,
  role        TEXT NOT NULL,          -- 'user' | 'assistant'
  content     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  last_accessed_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE memories_fts USING fts5(content, tokenize = 'porter unicode61');
CREATE TABLE channel_sessions (      -- owned by the channels store, same file family
  chat_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, updated_at TEXT NOT NULL
);
```

FTS rows are maintained by the store itself (insert/delete in the same
transaction), not by triggers, to keep the SQL surface small.

## Scope and isolation rules

Recall crosses sessions but must not leak between people or groups
([0007](../decisions/0007-shared-long-term-memory.md)):

- **Local surfaces** (CLI/TUI/WebUI on this machine): scope `local`
  (single-user device). Recall searches the current scope first, then
  `local`.
- **Chat channels**: memories from a chat are scoped to that chat
  (`chat:<platform>:<chatId>[:<topicId>]`); DMs additionally write the
  sender's user scope (`user:<platform>:<senderId>`) for facts the
  sender states about themselves. Group content is never promoted to
  `local` or another chat's scope.
- The hook context therefore needs the scope: extend `MemoryHookContext`
  with an optional `{ kind, id }` memory scope, threaded from the run
  input through the in-process bridge (the protocol wire types do not
  change; this is server-internal).

## Record policy (phase 1)

Record exactly what the existing hooks already see — the user message
and the final assistant text per run — with these guards:

- Skip fast-path command exchanges (channel commands never reach the
  hooks) and empty/whitespace content.
- Truncate stored content at 4000 characters (marker appended), so one
  pasted document cannot become permanent bulk.
- **Secret scrubbing by refusal**: if content matches credential patterns
  (API-key-shaped tokens, `Authorization:` material, PEM private-key
  blocks, `key =`/`token =` assignments), skip recording that entry
  entirely. Refusing is safer than partial redaction that leaves a
  usable fragment behind. Counts may be logged; content never is.

Model-extracted "facts" (summarizing turns into durable statements) are
a phase-2 option once phase-1 recall quality is measured; the store
schema already tolerates them as ordinary rows.

## Recall policy (phase 1)

On `recall(query, { sessionId, scope })`:

1. Build an FTS5 MATCH expression from the query's alphanumeric terms
   (length ≥ 3, max 8 terms, OR semantics). Raw user text is never
   interpolated into SQL — terms are tokenized and quoted, so operators
   and quotes in chat input cannot break or bend the query.
2. Search the current scope first, then `local` (for chat runs), ranked
   by FTS5 bm25 with a recency bump; take at most 5 entries and at most
   ~1500 characters total. Update `last_accessed_at`/`access_count`.
3. Return entries as strings (`[scope, date] content` one-liners); the
   existing loop already injects them as a `Recalled memory:` system
   message, and hook failures remain non-fatal via `onHookError`.

## Forgetting and management

- Phase 1: retention is manual. A management surface (CLI
  `anon memory list|delete` and, later, the API that arrives with the
  Elysia migration in [0015](../decisions/0015-webui-stack.md)) can list
  and delete rows by id; deleting a memory also deletes its FTS row.
- No TTL in phase 1. If unbounded growth becomes real, add age-based
  pruning behind a config switch rather than silent expiry.

## Sequencing and tests

1. `src/runtime/memory/` store (open/migrate, record with scrubbing,
   FTS recall with scope merge) implementing `MemoryHooks`, wired as
   the default hooks in the composed runner when the DB is enabled.
2. Scope threading from channels (bridge `send(..., scope)`).
3. Management commands/API.

Tests (temp DBs, offline): record→recall round-trip; scope isolation
(group A content invisible in group B; local fallback works);
FTS-hostile queries (quotes, `NEAR(`, operators) cannot error or widen
results; secret-shaped content is skipped; truncation; access stats
update; migration from an empty file.

## Open decisions

- Database location: XDG data dir (`~/.local/share/anon/anon.db`)
  vs beside other anon files in `~/.config/anon/` for simplicity.
- Whether local-surface sessions should also write a `user` scope
  distinct from `local` (only matters once multiple local users exist).
- Channel session mapping: same database file (one store module owns
  both tables) vs the channels zone's own file — implementation detail
  for V2-01, either way behind the same `bun:sqlite` store pattern.
