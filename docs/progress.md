# Development progress

This file records the actual implementation state of super-anon. A plan elsewhere in `docs/` does not mean the capability exists; status here is based on the files in the repository and recorded verification.

## Current state

- The repository holds the agent conventions in [AGENTS.md](../AGENTS.md), the [architecture](design/architecture.md), the [decision records](decisions/), and this file.
- No Bun project has been initialized yet: there is no `package.json`, `tsconfig.json`, source code, or test. No capability is implemented.

## Versions and tasks

Phase scope is confirmed in [0008](decisions/0008-v1-core-skeleton-scope.md). The task breakdown below is a draft; refine it as design proceeds, and record each task's actual status and verification evidence here.

Status values: `todo`, `in progress`, `blocked`, `done` (verified).

### v1: core skeleton

| ID | Task | Depends on | Status |
| --- | --- | --- | --- |
| V1-01 | Scaffold the Bun + TypeScript project: strict `tsconfig.json`, `package.json` scripts for type checking and tests, and the `anon` entry point | none | todo |
| V1-02 | Model access layer: one interface with streaming, cancellation, and timeouts, a Magpie gateway backend, and model doubles for tests | V1-01 | todo |
| V1-03 | Tool runtime: a tool registry with argument validation, and an MCP client so models can use MCP tools such as search and fetch | V1-01 | todo |
| V1-04 | Native agent loop: call the model, run tools, and feed results back until the task ends, with budgets and cancellation | V1-02, V1-03 | todo |
| V1-05 | `anon` CLI: an interactive session and subcommands on top of the loop | V1-04 | todo |
| V1-06 | ACP delegation: start third-party harnesses as ACP agents, decide their permission requests under anon's rules, collect results, and own each process's lifecycle | V1-03 | todo |
| V1-07 | Model registry: per-model benchmark scores (coding, math, reasoning, SWE-bench, ...) plus cost and latency | V1-01 | todo |
| V1-08 | Model-selection MCP: rank the models reachable through Magpie or direct providers on registry scores and online benchmark lookup | V1-03, V1-07, V1-09, V1-10 | todo |
| V1-09 | Magpie agent plugin in connect-only mode: `magpie.agent` in `package.json` and the agent definition, added from local JSON or the Hub; anon reads the gateway address, dedicated key, and model catalog that Magpie writes, and disconnecting restores the previous configuration | V1-02 | todo |
| V1-10 | Direct provider backend: provider API keys configured in anon, used when anon is not connected to Magpie | V1-02 | todo |

### Next stage

| ID | Task | Depends on | Status |
| --- | --- | --- | --- |
| N-01 | `Anon` chat service: a resident service with WeChat, Lark, and Telegram adapters, group and @-mention triggers, QR-code login, and replies to the source channel | v1 | todo |
| N-02 | Full team dispatch: the strong model dispatches a small team of native sub-agents and ACP harnesses and merges the result | v1 | todo |

### Not yet scheduled

- Long-term memory shared across sessions ([0007](decisions/0007-shared-long-term-memory.md)).

## Checkpoints

Saved when the context window nears capacity or a session is handed off, newest first: commits made, verifications in flight, decisions awaiting the user, and the locations of key files and evidence.

_None yet._
