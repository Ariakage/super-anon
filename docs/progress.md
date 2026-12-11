# Development progress

This file records the actual implementation state of super-anon. A plan elsewhere in `docs/` does not mean the capability exists; status here is based on the files in the repository and recorded verification.

## Current state

- The repository holds the agent conventions in [AGENTS.md](../AGENTS.md), the [architecture](design/architecture.md), the [decision records](decisions/), and this file.
- The Bun + TypeScript project is scaffolded (V1-01): strict `tsconfig.json`, `package.json` scripts for type checking and tests, the `anon` entry point in `src/main.ts`, the source layout of [0013](decisions/0013-source-layout.md), and the import-boundary test.
- Foundation layers are implemented with offline tests (V1-02, V1-03, V1-07, V1-13, V1-14): the event and Session API protocol in `src/protocol/`, prompt assembly in `src/prompts/`, streaming model access with four protocol adapters in `src/runtime/model-access/`, the validated model registry in `src/runtime/model-registry/`, and the tool runtime with an MCP client in `src/runtime/tools/`.
- The Router loop with the in-process Session API and the memory hooks (V1-04, V1-12) is implemented in `src/runtime/router/`, the Session API client in `src/client/` (V1-16), direct provider endpoint configuration in `src/runtime/provider-config/` (V1-10), and the Magpie connect-only plugin plus `magpie.json` watcher in `integrations/magpie/` and `src/runtime/magpie/` (V1-09). Not implemented yet: Workers, the local service, the CLI/TUI/WebUI, and the `model-selector` MCP — the `serve` and CLI stubs still throw explicit not-implemented errors naming their tasks (V1-15, V1-05), so there is still no end-to-end capability.

## Versions and tasks

Phase scope is confirmed in [0008](decisions/0008-v1-core-skeleton-scope.md). The task breakdown below is a draft; refine it as design proceeds, and record each task's actual status and verification evidence here.

Status values: `todo`, `in progress`, `blocked`, `done` (verified).

### v1, first milestone: headless core with the CLI and a basic TUI

| ID | Task | Depends on | Status |
| --- | --- | --- | --- |
| V1-01 | Scaffold the Bun + TypeScript project: strict `tsconfig.json`, `package.json` scripts for type checking and tests, the `anon` entry point, the source layout of [0013](decisions/0013-source-layout.md), and the import-boundary test | none | done |
| V1-02 | Model access layer in `src/runtime/`: one interface with streaming, cancellation, and timeouts; protocol adapters for OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Gemini; model doubles for tests | V1-01 | done |
| V1-03 | Tool runtime: a tool registry with argument validation, and an MCP client so models can use MCP tools such as search and fetch | V1-01 | done |
| V1-04 | Router loop: the strong model calls tools and feeds results back until the task ends, with budgets and cancellation; the runtime implements the Session API in-process and publishes events | V1-02, V1-03, V1-13, V1-14 | done |
| V1-05 | `anon` CLI in `src/cli/`: one-shot commands as a client of the local service, with line-based output and a status line for each running Worker (model, state, elapsed time) | V1-11, V1-15, V1-16 | todo |
| V1-06 | ACP Workers: a generic ACP client on `@agentclientprotocol/sdk` (protocol version 1) that starts harnesses from their configured launch commands, decides their permission requests under anon's rules, and owns each process's lifecycle; an abnormal process exit ends that Worker with a failure report; acceptance with Codex (`codex-acp`) and Gemini CLI (`gemini --acp`) | V1-03, V1-11 | todo |
| V1-07 | Model registry: `~/.config/anon/models.json` with a schema and validation, per-model benchmark scores plus cost and latency, and an example file; no shipped scores | V1-01 | done |
| V1-08 | `model-selector` MCP: deterministic ranking by task-type weights with cost and latency filters, used by the Router with online lookup for the final pick, falling back to the local ranking; the Router publishes the ranking, the pick, and its reasons as events | V1-03, V1-04, V1-07, V1-09, V1-10 | todo |
| V1-09 | Magpie agent plugin in connect-only mode, in `integrations/magpie/`: `magpie.agent` in `package.json` and the agent definition, writing `~/.config/anon/magpie.json`; anon watches and hot-reloads the file; disconnect restores it | V1-02 | done |
| V1-10 | Direct provider endpoints: generic base URL, API key, protocol, and models per endpoint, with no vendor presets | V1-02 | done |
| V1-11 | Work items and native Workers: work item states (queued, running, done, failed, timed out) published as Worker events, isolated contexts, native sub-agents on picked models with no nested dispatch, structured reports (summary, artifacts, errors or blockers), concurrent dispatch under default limits (concurrent Workers with a default between 3 and 5, and turns and a timeout per Worker), and one combined report of results and failures to the Router without stopping its loop ([0010](decisions/0010-worker-guardrails.md)) | V1-04 | todo |
| V1-12 | Memory hooks in the Router's loop, defined without implementation | V1-04 | done |
| V1-13 | Event protocol and Session API types in `src/protocol/`: the event envelope (session id, sequence number, timestamp, type, and the work item id for Worker events) and events for sessions, Router decisions, model selection, the Worker lifecycle and output, and the streamed answer | V1-01 | done |
| V1-14 | Prompt assembly in `src/prompts/`: Router and Worker templates as Markdown or TypeScript files (Markdown imported as text), `PromptAssembler` with the fixed section order, the policy boundary for discovered instructions and Skills, and snapshot tests that keep the first section byte-identical across turns ([0014](decisions/0014-prompt-assembly.md)) | V1-01 | done |
| V1-15 | Local service `anon serve` in `src/server/`: the Session API over HTTP and the event stream over WebSocket on `Bun.serve`, `127.0.0.1` only, a token per start, `Host` and `Origin` checks, a single instance per user, and cleanup after a crash ([0012](decisions/0012-resident-local-service.md)) | V1-04, V1-13 | todo |
| V1-16 | Session API client in `src/client/`, usable in Bun and in browsers | V1-13 | done |
| V1-17 | Basic TUI in `src/tui/`: an interactive conversation as a client of the local service, with concurrent Worker status and streamed output | V1-11, V1-15, V1-16 | todo |

### v1, second milestone: WebUI

Starts once the first milestone works.

| ID | Task | Depends on | Status |
| --- | --- | --- | --- |
| V1-18 | WebUI in `src/web/`, served by the local service: the current session and each Worker's kind, state, model, and elapsed time live, and conversations started from the browser | V1-11, V1-15, V1-16 | todo |

### v2: full Super Agent

| ID | Task | Depends on | Status |
| --- | --- | --- | --- |
| V2-01 | `Anon` chat service in `src/channels/`: WeChat, Lark, and Telegram adapters as clients of the local service, QR-code login, event triggers such as @-mentions, and replies to the source channel | v1 | todo |
| V2-02 | Fast-path and slow-path filter for incoming chat messages | V2-01 | todo |
| V2-03 | Long-term memory shared across sessions, with on-demand recall through the memory hooks | v1 | todo |
| V2-04 | Long-task fault tolerance (Watchdog) and collaboration or shared state across Workers where needed | v1 | todo |
| V2-05 | Publish the Magpie plugin to npm and list it in Magpie's plugin market | V1-09 | todo |

V2-05 is not a v2 feature: it can happen whenever the plugin is stable, and is listed here only because it follows v1.

## Checkpoints

Saved when the context window nears capacity or a session is handed off, newest first: commits made, verifications in flight, decisions awaiting the user, and the locations of key files and evidence.

- 2026-12-11: Follow-up findings from the second batch handled. (1) ADR 0003 revised to the verified Magpie plugin shape (`magpie.agent` as a string path to a moejs module exporting `agent` + `connect`); config path unified — the plugin writes the fixed canonical `~/.config/anon/magpie.json` because its moejs module cannot read `XDG_CONFIG_HOME` (Magpie installs only a `console` global for agent modules), and the runtime resolves `$XDG_CONFIG_HOME/anon/magpie.json` first, falling back to `~/.config` when the XDG file is absent (`magpieConfigPaths` in the loader and watcher; an existing invalid XDG file is an error, not a fall-through). (2) `ModelMessage` extended with structured assistant `toolCalls` and tool `toolName`; all four adapters replay native shapes (OpenAI `tool_calls` / `function_call` + `function_call_output`, Anthropic `tool_use` / `tool_result`, Gemini `functionCall` / `functionResponse` matched by name) and the Router loop records them in history. (3) ADR 0012 now binds V1-15: request logs must strip or redact the query string, which carries the WebSocket `?token=`, and never log the token. Verified with `bun run check`: `tsc --noEmit` clean; `bun test` 192 pass / 0 fail across 15 files. Next unchanged: V1-11 Workers, V1-15 local service, V1-08 `model-selector` MCP.
- 2026-12-11: Second parallel batch V1-04 (with V1-12 memory hooks defined, no-op default), V1-09, V1-10, and V1-16 done, each in an isolated worktree and integrated onto main by cherry-pick; the runtime barrel was extended at integration and the colliding `toModelEndpoints` exports were qualified as `providerConfigToModelEndpoints` / `magpieConfigToModelEndpoints`. Verified on main with `bun run check`: `tsc --noEmit` clean; `bun test` 182 pass / 0 fail across 15 files, 1 snapshot (540 expect calls). All offline (fake model clients, temp files, fake fetch/WebSocket, injected file watcher). Recorded findings for follow-up: (1) current Magpie docs and source define `magpie.agent` as a string path to a module exporting an `agent` object and a required `connect` function in connect-only mode, which narrows [0003](decisions/0003-connect-to-magpie-as-an-agent.md)'s "single agent definition, no runtime module" consequence — the plugin follows the current spec (`integrations/magpie/agent.js`), and 0003 may need a revision; the plugin's fixed `~/.config/anon/magpie.json` also diverges from the runtime reader's XDG-first path (0003's open question). (2) `ModelMessage` cannot represent assistant tool calls, so the Router loop's history may be rejected by strict live providers until the message type is widened. (3) V1-15 must implement exactly the client contract from V1-16: `POST/GET /sessions`, `POST /sessions/:id/messages`, `POST /sessions/:id/cancel`, `GET /sessions/:id`, `WS /sessions/:id/events?token=...`, Bearer token on every HTTP request, user-only `127.0.0.1` with `Host`/`Origin` checks, and no token in logs. Next: V1-11 Workers (depends on V1-04), V1-15 local service (depends on V1-04 and V1-13), and V1-08 `model-selector` MCP (depends on V1-03, V1-04, V1-07, V1-09, V1-10 — all done).
- 2026-12-11: Parallel batch V1-02, V1-03, V1-07, V1-13, V1-14 done, each developed in an isolated worktree on its own branch and integrated onto main by cherry-pick, followed by the `src/runtime/index.ts` barrel and this record. Verified on main with `bun run check`: `tsc --noEmit` clean; `bun test` 102 pass / 0 fail across 9 files, 1 snapshot (270 expect calls). All tests are offline and use doubles (fake fetch, fake model clients, in-memory MCP loopback, temp registry files). Follow-up notes: V1-03 hand-rolls the MCP client over a transport interface instead of adding an SDK dependency; V1-02 adapter base URLs are literal (OpenAI adapters expect the version prefix included in `baseUrl`, Anthropic appends `/v1/messages`, Gemini appends `/models/...` expecting e.g. `/v1beta`) and terminal-event strictness varies by protocol (Responses, Anthropic, and Gemini error on EOF before their terminal event; OpenAI Chat completes at `[DONE]` or EOF); the model access layer uses fetch inside `src/runtime/` per the V1-02 task text, reading [0011](decisions/0011-headless-runtime-event-stream.md)'s "no HTTP code" as no HTTP server or surface code. Next: V1-04 Router loop (depends on V1-02, V1-03, V1-13, V1-14 — all done), and V1-09 / V1-10 (depend on V1-02).
- 2026-12-11: V1-01 scaffold done. Verified with `bun run check` (`tsc --noEmit` clean; `bun test` 11 pass across `test/import-boundaries.test.ts` and `test/main.test.ts`) and manual entry runs (`--help` exits 0; `serve` and other commands exit 1 with not-implemented errors naming V1-15 and V1-05). Key files: `package.json`, `tsconfig.json`, `src/main.ts`, `test/import-boundaries.test.ts`. Next: V1-02, V1-03, V1-07, V1-13, V1-14 can proceed in parallel.
