# Architecture

This document describes the super-anon architecture as confirmed with the user on 2026-12-11, based on a hand-drawn sketch reviewed together. It is a design, not a status report: none of it is implemented yet. Actual status lives in [docs/progress.md](../progress.md), and each confirmed direction has a record in [docs/decisions/](../decisions/).

## Overview

super-anon is a super-agent built with Bun and TypeScript. It works in two modes on equal footing ([0001](../decisions/0001-standalone-harness-and-super-agent.md)):

- **Standalone harness**: anon runs its own agent loop, calling models, executing tools, and feeding results back to the model until the task ends.
- **Super Agent**: anon delegates to third-party harnesses over ACP and has a strong model dispatch small teams.

Users reach it through two surfaces ([0006](../decisions/0006-cli-and-chat-service-surfaces.md)): the `anon` terminal CLI, and `Anon`, a resident bot service on chat platforms. anon reaches models through the [Magpie](https://github.com/yetone/magpie) gateway first, connected as a Magpie agent, or through provider APIs directly ([0003](../decisions/0003-connect-to-magpie-as-an-agent.md), [0009](../decisions/0009-model-access-magpie-first.md)).

```mermaid
flowchart TB
  channels["Chat channels: WeChat, Lark, Telegram"]
  bot["Anon chat service"]
  cli["anon CLI"]
  core["Super Agent core: native agent loop driven by a strong model"]
  memory[("Long-term memory shared across sessions")]
  select["Model-selection MCP over the model registry"]
  web["Online benchmark lookup through search and fetch"]
  access["Model access layer"]
  magpie["Magpie gateway at 127.0.0.1:3425, connect-only"]
  direct["Provider APIs, configured directly"]
  harness["Third-party harnesses over ACP"]
  team["Small team"]
  sub["Native sub-agents on selected small models"]

  channels -->|"added to a group or @-mentioned"| bot
  bot --> core
  cli --> core
  core <--> memory
  core --> select
  core --> web
  core --> access
  access -->|"first"| magpie
  access -->|"alternative"| direct
  magpie -.->|"syncs gateway address, dedicated key, model catalog"| access
  core -->|"delegate"| harness
  core -->|"dispatch"| team
  team --> sub
  team --> harness
  team -->|"result"| bot
  bot -->|"reply to the source channel"| channels
```

## Components

### Surfaces

- **`anon` CLI**: the terminal surface, used interactively or through subcommands. It is the only surface in v1.
- **`Anon` chat service**: a resident bot service on WeChat, Lark (Feishu), and Telegram. It is connected to chats or added to groups, and triggers automatically when @-mentioned. Accounts connect through QR-code login or similar methods, and results go back to the channel the request came from.

Both surfaces use the same core, and the core does not depend on either of them.

### Super Agent core

- **Native agent loop**: the standalone harness mode. A strong model drives the loop and gets MCP tools such as search and fetch.
- **ACP delegation**: anon acts as an ACP client, and each third-party harness runs as an ACP agent in a process that anon starts and owns ([0002](../decisions/0002-delegate-over-acp.md)).
- **Team dispatch**: when a task arrives, for example through an @-mention in a chat, the strong model dynamically dispatches a small team and collects the result ([0005](../decisions/0005-strong-model-dispatches-small-team.md)). Members mix native sub-agents running on selected models and third-party harnesses over ACP.

### Model access

Model access has one interface with two backends ([0009](../decisions/0009-model-access-magpie-first.md)):

- **Magpie gateway, first**: anon ships a Magpie agent plugin that follows Magpie's agent plugin specification (`magpie.agent` in `package.json`), so anon appears on Magpie's Agents page. Users add it from local JSON configuration or pull it from the Hub. In connect-only mode, Magpie syncs the gateway address, a key dedicated to anon, and the model catalog, and leaves model choice to anon. Configuration writes are reversible, and disconnecting restores anon's previous configuration ([0003](../decisions/0003-connect-to-magpie-as-an-agent.md)).
- **Direct provider APIs**: when anon is not connected to Magpie, users can configure provider API keys directly.

### Model selection

The strong model picks models, often small models, by conditions; Magpie does not pick them ([0004](../decisions/0004-model-selection-mcp.md)):

- **Model registry**: for each model, separate scores on different benchmarks (for example coding, math, reasoning, and SWE-bench) together with conditions such as cost and latency. "Leaderboard" means these per-dimension scores, not one fixed external ranking.
- **Online lookup**: the strong model can search the web (MCP Search, fetch) for the latest benchmark results in a domain at run time.
- **Model-selection MCP**: lets the strong model find the model best suited to the current task, ranking the reachable models on the registry scores and the online results together.

### Long-term memory

Memory persists across sessions and is shared across surfaces and channels ([0007](../decisions/0007-shared-long-term-memory.md)).

## Flows

### CLI task (v1)

1. The user gives `anon` a task, in an interactive session or through a subcommand.
2. The native loop runs: the strong model reasons, calls tools such as search and fetch, and gets the results back. Model requests go through Magpie when anon is connected to it, or straight to a configured provider.
3. Along the way it can consult the model-selection MCP, or delegate a subtask to a third-party harness over ACP.
4. The loop ends when the task is done, and the CLI shows the result.

### Connecting to Magpie (v1)

1. The user adds anon's agent plugin to Magpie, from local JSON configuration or from the Hub.
2. The user switches anon on in Magpie's Agents page; there is no model picker in connect-only mode.
3. Magpie writes the gateway address, anon's dedicated key, and the model catalog into anon's configuration, and syncs them again when the catalog changes.
4. Switching anon off restores anon's previous configuration.

### Chat task (next stage)

1. Someone @-mentions Anon in a WeChat, Lark, or Telegram chat it has joined.
2. The chat service passes the request to the core.
3. The strong model dispatches a small team of native sub-agents and ACP harnesses.
4. The team's result goes back to the source channel.

## Phases

Scope per phase follows [0008](../decisions/0008-v1-core-skeleton-scope.md); the task breakdown is in [docs/progress.md](../progress.md).

| Phase | Scope |
| --- | --- |
| v1: core skeleton | Native agent loop, ACP delegation, the model-selection MCP, and both model backends (Magpie in connect-only mode, direct provider APIs), delivered through the `anon` CLI |
| Next stage | `Anon` chat service with WeChat, Lark, and Telegram; full team dispatch |
| Not yet scheduled | Long-term memory |

## Open questions

These are undecided. Each gets its own decision record once settled.

- Which of the Magpie gateway's compatible APIs anon speaks, and which providers it supports directly in v1.
- The anon configuration file that Magpie writes: its path, format, and keys, and whether anon reloads it while running.
- Where the Magpie plugin is published and under which name, whether it needs a runtime part, and the minimum Magpie version.
- How the model chosen through the model-selection MCP is used in v1: switching the current loop's model, or running a native sub-agent on it.
- Whether the MCP or the strong model combines registry and online scores, how they are weighted, and what happens when online lookup fails or is unavailable.
- The model registry's file format and location.
- Which ACP agents to support first, and which ACP version to target.
- Who may trigger what in group chats, since anyone in a group can @-mention the bot.
- Each chat platform's integration method (official bot or app APIs, or logging in an account by QR code) and its terms of use.
- Memory storage, retention, and forgetting, and its scope: what is shared across users, groups, and surfaces, and how secrets stay out.
- Team size limits and budgets, how the strong model splits work and merges results, and how member results are checked.
