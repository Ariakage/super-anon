# Architecture

This document describes the super-anon architecture as confirmed with the user on 2026-12-11, based on a hand-drawn sketch reviewed together and the decisions that followed. It is a design, not a status report: none of it is implemented yet. Actual status lives in [docs/progress.md](../progress.md), and each confirmed direction has a record in [docs/decisions/](../decisions/).

## Overview

super-anon is a super-agent built with Bun and TypeScript. It works in two modes on equal footing ([0001](../decisions/0001-standalone-harness-and-super-agent.md)):

- **Standalone harness**: anon runs its own agent loop, calling models, executing tools, and feeding results back to the model until the task ends.
- **Super Agent**: a strong-model Router dispatches Workers, which are native sub-agents and third-party harnesses over ACP, and merges their reports ([0005](../decisions/0005-router-and-workers.md)).

The Router's loop without Workers is the standalone harness, so both modes share one loop.

Users reach anon through two surfaces ([0006](../decisions/0006-cli-and-chat-service-surfaces.md)): the `anon` terminal CLI in v1, and `Anon`, a resident bot service on chat platforms, in v2. anon reaches models through the [Magpie](https://github.com/yetone/magpie) gateway first, connected as a Magpie agent, or through provider endpoints directly ([0003](../decisions/0003-connect-to-magpie-as-an-agent.md), [0009](../decisions/0009-model-access-magpie-first.md)).

```mermaid
flowchart TB
  channels["Chat channels: WeChat, Lark, Telegram (v2)"]
  bot["Anon chat service with fast and slow paths (v2)"]
  cli["anon CLI"]
  io["Channel input and output interface"]
  router["Router: the strong model's main loop"]
  memory[("Long-term memory with on-demand recall (v2)")]
  select["Model-selection MCP over the model registry"]
  web["Online benchmark lookup through search and fetch"]
  native["Native Workers on picked models"]
  harness["ACP Workers: third-party harnesses"]
  access["Model access layer: protocol adapters"]
  magpie["Magpie gateway at 127.0.0.1:3425, connect-only"]
  direct["Direct provider endpoints"]

  channels -->|"events such as an @-mention"| bot
  bot --> io
  cli --> io
  io --> router
  router <-.->|"memory hooks"| memory
  router --> select
  router --> web
  router -->|"work items, run concurrently"| native
  router -->|"work items, run concurrently"| harness
  native -->|"report"| router
  harness -->|"report"| router
  router --> access
  native --> access
  access -->|"first"| magpie
  access -->|"alternative"| direct
  router -->|"answer"| io
  io -->|"reply to the source channel"| bot
  bot --> channels
```

## Components

### Surfaces and channel interface

- **`anon` CLI**: the terminal surface, used interactively or through subcommands. It is the surface of v1. While Workers run, it shows each Worker's model, state, and elapsed time live.
- **`Anon` chat service** (v2): a resident bot service on WeChat, Lark (Feishu), and Telegram. It is connected to chats or added to groups and is triggered by events such as an @-mention. Accounts connect through QR-code login or similar methods. Incoming messages pass a two-level filter, a fast path and a slow path, and results go back to the channel the request came from.
- **Channel input and output interface**: both surfaces reach the Router through it. v1 defines it, and the CLI is its first implementation, so the chat service plugs in without changes to the core.

### Router and Workers

([0005](../decisions/0005-router-and-workers.md))

- **Router**: the strong model leads the main loop. It splits a task into subtasks, picks a model for each through the model-selection MCP, dispatches them to Workers, and merges the reports into the answer. It also has MCP tools such as search and fetch.
- **Workers**: native sub-agents (anon's own loop on the model the Router picked) and third-party harnesses over ACP. Each gets a work item with an isolated context. In v1, Workers run concurrently and independently, never reply to the user directly, do not talk to each other, and report back to the Router.
- **Guardrails** ([0010](../decisions/0010-worker-guardrails.md)): limits are on by default for concurrent Workers (a default between 3 and 5, with the rest queued), for turns per Worker, and for time per Worker. When some Workers fail or time out, the main loop goes on: the Router gets the successful results and the errors together, and the strong model decides whether to retry, fall back, or summarize.
- **Work items**: v1 defines the work item state interface; v2 adds long-task fault tolerance, such as a Watchdog, and collaboration or shared state across Workers where needed.

### ACP delegation

anon is a generic ACP client built on the official TypeScript SDK, `@agentclientprotocol/sdk`, targeting protocol version 1. Any ACP agent works once its launch command is configured. Each harness runs in a process that anon starts and owns. Acceptance runs against Codex (through `codex-acp`) and Gemini CLI (through `gemini --acp`) ([0002](../decisions/0002-delegate-over-acp.md)).

### Model access

Model access has one interface, with an adapter per protocol (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini) and two backends ([0009](../decisions/0009-model-access-magpie-first.md)):

- **Magpie gateway, first**: anon ships a Magpie agent plugin (`magpie.agent` in `package.json`) in connect-only mode, so anon appears on Magpie's Agents page without a model picker. Magpie writes the gateway address, a key dedicated to anon, and the model catalog to `~/.config/anon/magpie.json`, rewrites it when its models change, and restores it on disconnect. anon watches the file and applies changes while it runs. The plugin lives in the anon repository, is added from its local folder at first, and goes to npm and Magpie's plugin market once stable ([0003](../decisions/0003-connect-to-magpie-as-an-agent.md)).
- **Direct provider endpoints**: when anon is not connected to Magpie, users configure generic endpoints, each with a base URL, an API key, its protocol, and the models to use. anon ships no vendor presets.

### Model selection

([0004](../decisions/0004-model-selection-mcp.md))

- **Model registry**: `~/.config/anon/models.json`, validated against a schema. For each model, separate scores on different benchmarks (for example coding, math, reasoning, and SWE-bench) together with conditions such as cost and latency. anon ships no scores; the repository provides an example file only.
- **Model-selection MCP**: ranks the reachable models deterministically, weighting score dimensions by task type and filtering by cost and latency.
- **Online lookup and the final pick**: the Router searches the web (MCP Search, fetch) for the latest benchmark results, weighs them against the ranking, and picks with its reasons. When lookup fails, the local ranking is used alone.

### Long-term memory (v2)

Memory persists across sessions, is shared across surfaces and channels, and is recalled on demand ([0007](../decisions/0007-shared-long-term-memory.md)). v1 defines only the hooks where it plugs into the Router's loop.

## Flows

### CLI task (v1)

1. The user gives `anon` a task, in an interactive session or through a subcommand.
2. The Router reasons and calls tools. For a task worth splitting, it asks the model-selection MCP for a ranking, checks online results, and picks a model per subtask.
3. It dispatches work items to Workers, native sub-agents and ACP harnesses, which run concurrently within the limits and report back. Meanwhile the CLI shows each Worker's model, state, and elapsed time.
4. The Router merges the reports, including any failures, and decides whether to retry, fall back, or answer with what it has. The CLI shows the answer.

### Connecting to Magpie (v1)

1. The user adds anon's agent plugin to Magpie: from the local folder at first, from the plugin market once it is listed.
2. The user switches anon on in Magpie's Agents page; there is no model picker in connect-only mode.
3. Magpie writes the gateway address, anon's dedicated key, and the model catalog to `~/.config/anon/magpie.json`, and rewrites it when its models change. anon applies each change while it runs.
4. Switching anon off restores the file.

### Chat task (v2)

1. A chat event, such as an @-mention in a WeChat, Lark, or Telegram group, reaches the chat service.
2. The fast path or the slow path handles it; work for the Router goes through the channel interface.
3. The Router dispatches Workers as in a CLI task, with memory recalled on demand.
4. The answer goes back to the source channel.

## Phases

Scope per phase follows [0008](../decisions/0008-v1-core-skeleton-scope.md); the task breakdown is in [docs/progress.md](../progress.md).

| Phase | Scope |
| --- | --- |
| v1: lightweight local loop with concurrent Workers | Router, model-selection MCP, concurrent native and ACP Workers with isolated work items, Worker guardrails (limits, partial-failure handling, live CLI status), both model backends (Magpie connect-only, direct endpoints), delivered through the `anon` CLI; interfaces defined, not implemented, for work item state, channel input and output, and memory hooks |
| v2: full Super Agent | `Anon` chat service with WeChat, Lark, and Telegram, QR-code login, event triggers, fast and slow paths, and replies to the source channel; long-term memory with on-demand recall; Watchdog and collaboration across Workers |

## Open questions

These are undecided. Each gets its own decision record once settled.

- The keys and shape of `magpie.json`, how hot reload treats requests in flight and an invalid file, whether the configuration folder follows `XDG_CONFIG_HOME`, the plugin's npm name, and the minimum Magpie version.
- How anon picks the protocol for each gateway model, and whether direct endpoints stay available while connected to Magpie.
- The task types and default weights for ranking, the registry's schema, the search provider behind MCP Search, and whether the Router picks models for ACP Workers.
- Which ACP client capabilities (file system access, terminals) anon offers harnesses in v1.
- The exact Worker limit defaults and whether users override them, whether failure reports include partial output, how the CLI shows status when its output is not a terminal, how the Router splits work and checks reports, and what a work item records.
- For v2: what the fast and slow paths handle, who may trigger what in group chats, each platform's integration method and terms of use, how chats map to sessions, and memory storage, recall, and isolation.
