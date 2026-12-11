# V2 long-term memory plan

Status: implemented (V2-03; 2026-12-11). This document began as the
implementation plan, so it keeps the plan's structure and records the
behavior that was implemented. Builds on
[0007](../decisions/0007-shared-long-term-memory.md) and the hooks
defined in V1-12 (`MemoryHooks.recall/record`, called by the Router
loop; recall results arrive as a `Recalled memory:` system message
before the first turn).

## Goal and non-goals

- Goal: memory that persists across sessions, is shared across surfaces
  on this machine, and is recalled on demand into the Router's context.
- Non-goals for the first release: embeddings/vector search,
  model-extracted durable facts, cross-device sync, and shared memory
  between different people (see scope rules — that is a privacy
  decision, not a default). Automatic context summarization is
  implemented separately, below.

## Storage: one SQLite file via `bun:sqlite`

- A single database, `anon.db`: the resident service opens it for
  memory, and `anon channels` opens the same file for the channel
  tables.
- Location (decided in [0016](../decisions/0016-v2-scope-channels-and-memory-store.md)):
  XDG data dir — `$XDG_DATA_HOME/anon/anon.db`, falling back to
  `~/.local/share/anon/anon.db`. (Config files stay in
  `~/.config/anon/`; memory is data, not configuration.)
- `PRAGMA user_version = 1` for schema versioning; WAL journal mode.
- Why SQLite over JSON/JSONL files: indexed FTS5 recall without scanning
  everything, atomic writes, and zero new dependencies (`bun:sqlite` is
  built in). Why not embeddings yet: keyword recall covers names,
  projects, and preferences — the common recall cases — without an
  embedding model, cost, or a second service to operate.

Schema (phase 1):

```sql
CREATE TABLE memories (
  uid         TEXT UNIQUE NOT NULL,   -- public id; the row's rowid joins the FTS table
  scope_kind  TEXT NOT NULL,          -- 'local' | 'chat' | 'user' | 'session' | 'shared'
  scope_id    TEXT NOT NULL,          -- e.g. 'telegram:12345' or 'local'
  session_id  TEXT,
  role        TEXT NOT NULL,          -- 'user' | 'assistant'
  content     TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  last_accessed_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_memories_scope ON memories(scope_kind, scope_id);
CREATE INDEX idx_memories_created_at ON memories(created_at);
CREATE VIRTUAL TABLE memories_fts USING fts5(mem_rowid UNINDEXED, content, tokenize = 'porter unicode61');
CREATE TABLE channel_sessions (      -- owned by the channels store, in the same file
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
  the `shared` tier, then `local`.
- **Chat channels**: group memories stay isolated in their chat scope
  (`chat:<platform>:<chatId>[:<topicId>]`) and are never promoted.
  DMs use the sender's user scope (`user:<platform>:<senderId>`),
  which the hooks mirror into the **`shared`** tier — so a fact from a
  Lark DM is findable in a Telegram session, and vice versa. The model
  can also promote an explicit fact with `memory_remember` (`share=true`).
- The hook context therefore needs the scope: `MemoryHookContext` and
  the record entry carry an optional `{ kind, id }` memory scope,
  threaded from the run input through the bridge. The loopback HTTP
  bridge forwards it as `SendMessageRequest.memoryScope`, which the
  service validates before the run (`src/channels/bridge.ts`).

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
schema already tolerates them as ordinary rows. Session summaries from
automatic context summarization (below) are recorded through the same
hooks as ordinary rows.

## Model-facing tools and Markdown (implemented)

- **`memory_search`** tool: the Router (and, when composed, Workers)
  can query memory on demand beyond the automatic recall injection.
  The tool is bound to the run's scope at registration time — the model
  cannot reach other chats' scopes — and returns Markdown
  (`## Memories matching "…"` with bulleted entries).
- **`memory_remember`** tool: stores one durable fact in the run's
  scope; `share=true` writes the shared tier instead. Secret-shaped
  content is refused with a model-visible explanation and never echoed.
- **Markdown rendering**: automatic recall is injected as a Markdown
  list under a `## Recalled memory` heading, and
  `store.exportMarkdown(scope?)` renders the whole store (grouped by
  scope, chronological) as a Markdown document for model/human reading.

## Automatic context summarization (implemented)

When the Router's estimated context exceeds a budget (default 8000
tokens by a chars/4 estimate, keeping the most recent 6 messages), the
loop summarizes older middle turns with the Router model itself,
replaces them with one `Context summary (earlier conversation)`
system message, publishes a `router.decision` event, and records the
summary through the memory hooks (`Session summary: …`) so it also
becomes durable cross-session memory. Summarization failures leave
history untouched and never fail the run; it can be tuned or disabled
per composition (`summarizeContext` in RouterDeps).

## Recall policy (phase 1)

On `recall(query, { sessionId, scope })`:

1. Build an FTS5 MATCH expression from the query's alphanumeric terms
   (length ≥ 3, max 8 terms, OR semantics). Raw user text is never
   interpolated into SQL — terms are tokenized and quoted, so operators
   and quotes in chat input cannot break or bend the query.
2. Search the run's scope first, then the `shared` tier, then `local`;
   each scope returns at most 5 rows ordered by FTS5 bm25 rank (newest
   first on equal rank), and the merged result keeps at most 5 entries
   and ~1500 characters in total. Update
   `last_accessed_at`/`access_count`.
3. Return entries as strings (`[scope, date] content` one-liners); the
   existing loop already injects them as a `Recalled memory:` system
   message, and hook failures remain non-fatal via `onHookError`.

## Forgetting and management

- Retention is manual. The management surface is implemented: `GET
  /admin/memory`, `GET /admin/memory.md`, and `DELETE /admin/memory/:id`
  on `anon serve` (Bearer-guarded, optional `scopeKind`/`scopeId`
  filter), the CLI `anon memory list|export|delete`, and the TUI
  `/memory` command; deleting a memory also deletes its FTS row.
- No TTL in phase 1. If unbounded growth becomes real, add age-based
  pruning behind a config switch rather than silent expiry.

## Sequencing and tests

1. `src/runtime/memory/` store (open/migrate, record with scrubbing,
   FTS recall with scope merge) implementing `MemoryHooks`, wired as
   the default hooks in the composed runner when the DB is enabled. Done.
2. Scope threading from channels (bridge `send(..., scope)`). Done.
3. Management commands/API. Done.

Tests (temp DBs, offline): record→recall round-trip; scope isolation
(group A content invisible in group B; local fallback works);
FTS-hostile queries (quotes, `NEAR(`, operators) cannot error or widen
results; secret-shaped content is skipped; truncation; access stats
update; migration from an empty file.

## Open decisions

- Whether local-surface sessions should also write a `user` scope
  distinct from `local` (only matters once multiple local users exist).

Resolved in [0016](../decisions/0016-v2-scope-channels-and-memory-store.md):
database location is the XDG data dir, and the channel session mapping
lives in the same `anon.db` file (its own table, written by the
channels store module).
