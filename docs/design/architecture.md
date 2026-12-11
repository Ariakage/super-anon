# Architecture

This document describes the super-anon architecture as confirmed with the user on 2026-12-11, based on a hand-drawn sketch reviewed together and the decisions that followed. It is a design, not a status report: v1 is implemented (headless core, `anon serve`, CLI, TUI, WebUI, Router/Workers, both model backends), and v2 is partly implemented (Telegram and Lark channels with the fast/slow path, long-term memory, the session watchdog); WeChat, collaboration across Workers, and the npm publication are not. Actual status lives in [docs/progress.md](../progress.md), and each confirmed direction has a record in [docs/decisions/](../decisions/).

## Overview

super-anon is a super-agent built with Bun and TypeScript. It works in two modes on equal footing ([0001](../decisions/0001-standalone-harness-and-super-agent.md)):

- **Standalone harness**: anon runs its own agent loop, calling models, executing tools, and feeding results back to the model until the task ends.
- **Super Agent**: a strong-model Router dispatches Workers, which are native sub-agents and third-party harnesses over ACP, and merges their reports ([0005](../decisions/0005-router-and-workers.md)).

The Router's loop without Workers is the standalone harness, so both modes share one loop.

The runtime is headless and exposes everything through a structured event stream and a Session API ([0011](../decisions/0011-headless-runtime-event-stream.md)). A resident local service, `anon serve`, hosts it ([0012](../decisions/0012-resident-local-service.md)). Every surface is a thin client of that service ([0006](../decisions/0006-surfaces.md)):
- the `anon` CLI and an interactive TUI, in the first v1 milestone;
- a local WebUI, in the second v1 milestone;
- `Anon`, a bot service on chat platforms, in v2.

anon reaches models through the [Magpie](https://github.com/yetone/magpie) gateway first, connected as a Magpie agent, or through provider endpoints directly ([0003](../decisions/0003-connect-to-magpie-as-an-agent.md), [0009](../decisions/0009-model-access-magpie-first.md)).

```mermaid
flowchart TB
  subgraph frontends["Thin frontends: src/cli, src/tui, src/web, src/channels"]
    cli["anon CLI"]
    tui["TUI"]
    webui["WebUI, second v1 milestone"]
    chat["Anon chat service on Telegram, Lark; WeChat deferred, v2"]
  end
  service["Local service: anon serve, HTTP and WebSocket on 127.0.0.1 with a start token"]
  subgraph runtime["Headless runtime: src/runtime"]
    api["Session API and event stream"]
    router["Router: the strong model's main loop"]
    prompts["PromptAssembler in src/prompts"]
    select["model-selector MCP over the model registry"]
    native["Native Workers on picked models"]
    harness["ACP Workers: third-party harnesses"]
    access["Model access layer: protocol adapters"]
    memory[("Memory hooks; long-term memory store (v2)")]
  end
  web["Online benchmark lookup through search and fetch"]
  magpie["Magpie gateway, connect-only"]
  direct["Direct provider endpoints"]

  cli & tui & webui & chat -->|"Session API over HTTP, events over WebSocket"| service
  service --> api
  api --> router
  router --> prompts
  router --> select
  router --> web
  router -->|"work items, run concurrently"| native
  router -->|"work items, run concurrently"| harness
  native -->|"structured report"| router
  harness -->|"report"| router
  router -.->|"memory hooks"| memory
  router --> access
  native --> access
  access -->|"first"| magpie
  access -->|"alternative"| direct
```

## Components

### Headless runtime, event stream, and Session API

([0011](../decisions/0011-headless-runtime-event-stream.md))

- `src/runtime/` holds the Router, the Workers, model access, tools, model selection, and prompt assembly. It contains no terminal, browser, or HTTP code.
- **Session API**: create and list sessions, send a message, cancel, read a session's state, and subscribe to its events.
- **Events** carry the session id, a sequence number, a timestamp, and a type, plus the work item id for Worker events. They cover session lifecycle, Router decisions, model selection results, the Worker lifecycle and streamed output, and the Router's streamed answer.
- The types live in `src/protocol/`, shared by the runtime, the service, and every client.

### Local service

([0012](../decisions/0012-resident-local-service.md))

- `anon serve` hosts the runtime. It exposes the Session API over HTTP and the event stream over WebSocket with **Elysia** on Bun ([0015](../decisions/0015-webui-stack.md) revisit path, executed 2026-12-11), and serves the WebUI's pages.
- It listens on `127.0.0.1` only and requires, on every request, a random token generated at each start. It also checks `Host` and `Origin`, and never logs the token.
- Sessions live in the service, so several frontends can follow one session, and a frontend can exit and come back to a running session.

### Surfaces

([0006](../decisions/0006-surfaces.md))

- **`anon` CLI**: one-shot commands with line-based output, printing each Worker's status while Workers run.
- **TUI**: an interactive conversation in the terminal, showing concurrent Workers' status and streamed output.
- **WebUI** (second v1 milestone): a local management and chat interface in the browser. It shows the current session and each Worker's kind, state, model, and elapsed time live, and the user can start a conversation from it.
- **`Anon` chat service** (v2): a bot service on Telegram and Lark (Feishu) in the first v2 release, with WeChat deferred ([0016](../decisions/0016-v2-scope-channels-and-memory-store.md)), triggered by events such as an @-mention. It has a fast-path and slow-path filter and replies to the source channel. It runs as `anon channels`, a client of a running `anon serve`; QR-code login belongs to the deferred WeChat route.

### Router and Workers

([0005](../decisions/0005-router-and-workers.md))

- **Router**: the strong model leads the main loop. It splits a task into subtasks, picks a model for each through the `model-selector` MCP, dispatches them to Workers, and merges the reports into the answer. It also has MCP tools such as search and fetch.
- **Workers**: native sub-agents (anon's own loop on the model the Router picked) and third-party harnesses over ACP. Each gets a work item with an isolated context. In v1, Workers run concurrently and independently. They never reply to the user directly, do not talk to each other, and do not dispatch other Workers. They report back to the Router in a compact structured format: a summary, artifacts, and errors or blockers.
- **Guardrails** ([0010](../decisions/0010-worker-guardrails.md)):
  - Limits are on by default: concurrent Workers (a default between 3 and 5, with the rest queued), turns per Worker, and time per Worker.
  - When some Workers fail or time out, the main loop goes on: the Router gets the successful results and the errors together, and the strong model decides whether to retry, fall back, or summarize.
  - Worker events drive live status in every frontend.
- **v2** adds long-task fault tolerance, such as a Watchdog, and collaboration or shared state across Workers where needed.

### Prompts

([0014](../decisions/0014-prompt-assembly.md))

- `src/prompts/` holds the templates as Markdown or TypeScript files. Markdown templates are imported as text, so they are bundled with the build. `PromptAssembler` builds every prompt.
- **Router prompt**: split tasks, pick models through `model-selector` with stated reasons (checking online scores when needed), dispatch Workers concurrently, handle partial failures, and write the final summary.
- **Worker prompt**: execute in isolation, never talk to the user, never dispatch other Workers in v1, and report in the structured format.
- **Order**, for upstream KV cache reuse:
  1. static rules and tool definitions;
  2. the workspace, Skills, and the model catalog;
  3. the time and the dynamic work item state.
- **Policy boundary**: discovered instructions and Skills sit in a delimited section, marked as task context only. The runtime enforces model routing, permissions, and the tool allowlist whatever the prompt says.

### ACP delegation

anon is a generic ACP client built on the official TypeScript SDK, `@agentclientprotocol/sdk`, targeting protocol version 1. Any ACP agent works once its launch command is configured. Each harness runs in a process that anon starts and owns, and an abnormal exit ends that Worker with a failure report. Acceptance runs against Codex (through `codex-acp`), Gemini CLI (through `gemini --acp`, API-key auth), and Antigravity CLI (through `agy acp`) ([0002](../decisions/0002-delegate-over-acp.md)).

### Model access

Model access has one interface, with an adapter per protocol (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini) and two backends ([0009](../decisions/0009-model-access-magpie-first.md)):

- **Magpie gateway, first** ([0003](../decisions/0003-connect-to-magpie-as-an-agent.md)):
  - anon ships a Magpie agent plugin in `integrations/magpie/` (`magpie.agent` in `package.json`) in connect-only mode, so anon appears on Magpie's Agents page without a model picker.
  - Magpie writes the gateway address, a key dedicated to anon, and the model catalog to `~/.config/anon/magpie.json`. It rewrites the file when its models change, and restores it on disconnect.
  - anon watches the file and applies changes while it runs.
  - The plugin is added from its local folder at first, and goes to npm and Magpie's plugin market once stable.
- **Direct provider endpoints**: when anon is not connected to Magpie, users configure generic endpoints, each with a base URL, an API key, its protocol, and the models to use. anon ships no vendor presets.

### Model selection

([0004](../decisions/0004-model-selection-mcp.md))

- **Model registry**: `~/.config/anon/models.json`, validated against a schema. For each model, it holds separate scores on different benchmarks (for example coding, math, reasoning, and SWE-bench) together with conditions such as cost and latency. anon ships no scores; the repository provides an example file only.
- **`model-selector` MCP**: ranks the reachable models deterministically, weighting score dimensions by task type and filtering by cost and latency.
- **Online lookup and the final pick**: the Router searches the web (MCP Search, fetch) for the latest benchmark results, weighs them against the ranking, and picks with its reasons. When lookup fails, the local ranking is used alone. The ranking, the pick, and its reasons are published as events.

### Long-term memory (v2)

Memory persists across sessions, is shared across surfaces and channels, and is recalled on demand ([0007](../decisions/0007-shared-long-term-memory.md)). v1 defined only the hooks where it plugs into the Router's loop; the v2 store behind them is implemented (V2-03) as one `bun:sqlite` database at the XDG data path with FTS5 recall, per-chat/user/local scopes plus a shared tier, secret-shaped content refused at record time, model-facing `memory_search`/`memory_remember` tools, and a management surface (admin API, `anon memory`, TUI `/memory`). See [v2-long-term-memory.md](v2-long-term-memory.md).

### Source layout

([0013](../decisions/0013-source-layout.md))

One package with layered directories:
- `src/protocol/`: the shared types.
- `src/prompts/`: the prompt templates and `PromptAssembler`.
- `src/runtime/`: the headless core.
- `src/server/`: the local service.
- `src/client/`: the Session API client.
- `src/cli/`, `src/tui/`, `src/web/`, and `src/channels/`: the frontends, which reach the runtime only through the client.
- `integrations/magpie/`: the Magpie plugin.

A test enforces the import boundaries.

## Flows

### Task from the CLI or the TUI (v1)

1. The CLI or the TUI connects to the local service and sends the task through the Session API.
2. The Router reasons and calls tools. For a task worth splitting, it asks `model-selector` for a ranking, checks online results, and picks a model per subtask.
3. It dispatches work items to Workers, which run concurrently within the limits. Worker events stream to every connected frontend, which shows each Worker's model, state, and elapsed time.
4. Workers report back in the structured format. The Router merges the reports, including any failures, and decides whether to retry, fall back, or answer with what it has. Then it streams the answer.

### Following a session in the WebUI (v1, second milestone)

1. The user opens the WebUI. anon opens the browser with the service's token.
2. The WebUI subscribes to the event stream and shows sessions, including one started from the TUI, with each Worker's kind, state, model, and elapsed time.
3. The user can send a message from the WebUI through the Session API.

### Connecting to Magpie (v1)

1. The user adds anon's agent plugin to Magpie: from the local folder at first, from the plugin market once it is listed.
2. The user switches anon on in Magpie's Agents page; there is no model picker in connect-only mode.
3. Magpie writes the gateway address, anon's dedicated key, and the model catalog to `~/.config/anon/magpie.json`, and rewrites it when its models change. anon applies each change while it runs.
4. Switching anon off restores the file.

### Chat task (v2)

1. A chat event, such as an @-mention in a Telegram or Lark group, reaches the chat service (`anon channels`).
2. The fast path or the slow path handles it. Work for the Router goes through the Session API.
3. The Router dispatches Workers as in a CLI task, with memory recalled on demand.
4. The answer goes back to the source channel.

## Phases

Scope per phase follows [0008](../decisions/0008-v1-core-skeleton-scope.md); the task breakdown is in [docs/progress.md](../progress.md).

| Phase | Scope |
| --- | --- |
| v1, first milestone | Headless runtime with the event stream and Session API; the local service `anon serve`; the CLI and a basic TUI; the Router with prompt assembly; the `model-selector` MCP; concurrent native and ACP Workers with guardrails; both model backends (Magpie connect-only, direct endpoints); memory hooks defined, not implemented |
| v1, second milestone | WebUI dashboard and chat |
| v2 | `Anon` chat service with Telegram and Lark first, WeChat deferred ([0016](../decisions/0016-v2-scope-channels-and-memory-store.md)); long-term memory with on-demand recall; Watchdog and collaboration across Workers |

## Open questions

These are undecided. Each gets its own decision record once settled; the ones settled since this document was written are listed after them.

- The full event schema, replay after reconnecting, and protocol versioning.
- Whether the TUI should start the service when it is not running (the CLI does; the TUI and `anon channels` only discover it), and whether the service stops when idle.
- Whether a command should open the WebUI in a browser: `anon serve` serves it and nothing opens it today.
- How much of the Worker report format goes to ACP Workers, how prompt regression evaluations run, and whether Worker reports have a size limit.
- The Magpie plugin's npm name and the minimum Magpie version.
- How anon picks the protocol for each gateway model, and whether direct endpoints stay available while connected to Magpie.
- Which search provider backs MCP Search, whether the Router picks models for ACP Workers, and whether the ranking's pinned task types and default weights should change.
- Which ACP client capabilities (file system access, terminals) anon offers harnesses in v1.
- The exact Worker limit defaults and whether users override them, whether failure reports include partial output, how the CLI shows status when its output is not a terminal, how the Router splits work and checks reports, and what a work item records.
- Whether anon should grow its own full agent/harness beyond the Router loop and native Workers: a tool-rich first-party harness (file read/write/edit, shell execution, code search) comparable to the ACP harnesses it delegates to, and possibly an ACP **agent** surface so other clients (e.g. Zed) can drive anon itself. Today anon's own loop is deliberately tool-poor (dispatch, model ranking, and memory tools only; native Workers get an empty registry in the default composition) and substantive work is delegated over ACP. Settling this decides whether a later version invests in first-party tools or stays a thin router over external harnesses.
- For v2: the WeChat form factor once it is scheduled (iLink DM vs WeCom groups), after a verification spike, and whether local-surface sessions should write a `user` scope distinct from `local`.

Settled since this document was written:

- Local clients find the service's port and token through the user-only state file of [0012](../decisions/0012-resident-local-service.md).
- The command layout: `anon` without arguments opens the TUI, `anon serve` hosts the local service and the WebUI, `anon channels` runs the chat adapters, and every other command runs through the CLI.
- The WebUI's browser code is bundled by Bun's HTML entry (React + Tailwind) at service startup and served by the service ([0015](../decisions/0015-webui-stack.md) revisit path).
- `magpie.json`'s keys and shape, hot reload of an invalid file and of requests in flight, and the XDG-first path with the canonical fallback ([0003](../decisions/0003-connect-to-magpie-as-an-agent.md)).
- The model registry's schema, with tags and per-model effort added in [0017](../decisions/0017-model-admin-and-live-settings.md).
- For v2: what the fast and slow paths handle, who may trigger what in group chats (mention gate plus deny-by-default allowlists), each platform's integration method (Telegram long polling, Lark WebSocket long connection), how chats map to sessions, and memory storage, recall, and isolation ([0016](../decisions/0016-v2-scope-channels-and-memory-store.md)).
