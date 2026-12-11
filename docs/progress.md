# Development progress

This file records the actual implementation state of super-anon. A plan elsewhere in `docs/` does not mean the capability exists; status here is based on the files in the repository and recorded verification.

## Current state

- The repository holds the agent conventions in [AGENTS.md](../AGENTS.md), the [architecture](design/architecture.md), the [decision records](decisions/), and this file.
- No Bun project has been initialized yet: there is no `package.json`, `tsconfig.json`, source code, or test. No capability is implemented.

## Versions and tasks

Phase scope is confirmed in [0008](decisions/0008-v1-core-skeleton-scope.md). The task breakdown below is a draft; refine it as design proceeds, and record each task's actual status and verification evidence here.

Status values: `todo`, `in progress`, `blocked`, `done` (verified).

### v1: lightweight local loop with concurrent Workers

| ID | Task | Depends on | Status |
| --- | --- | --- | --- |
| V1-01 | Scaffold the Bun + TypeScript project: strict `tsconfig.json`, `package.json` scripts for type checking and tests, and the `anon` entry point | none | todo |
| V1-02 | Model access layer: one interface with streaming, cancellation, and timeouts; protocol adapters for OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Gemini; model doubles for tests | V1-01 | todo |
| V1-03 | Tool runtime: a tool registry with argument validation, and an MCP client so models can use MCP tools such as search and fetch | V1-01 | todo |
| V1-04 | Router loop: the strong model calls tools and feeds results back until the task ends, with budgets and cancellation | V1-02, V1-03 | todo |
| V1-05 | `anon` CLI: an interactive session and subcommands, as the first implementation of the channel input and output interface, with live status for each running Worker (model, state, elapsed time) so that there is never a long stretch without output | V1-04, V1-11, V1-12 | todo |
| V1-06 | ACP Workers: a generic ACP client on `@agentclientprotocol/sdk` (protocol version 1) that starts harnesses from their configured launch commands, decides their permission requests under anon's rules, and owns each process's lifecycle; an abnormal process exit ends that Worker with a failure report; acceptance with Codex (`codex-acp`) and Gemini CLI (`gemini --acp`) | V1-03, V1-11 | todo |
| V1-07 | Model registry: `~/.config/anon/models.json` with a schema and validation, per-model benchmark scores plus cost and latency, and an example file; no shipped scores | V1-01 | todo |
| V1-08 | Model-selection MCP: deterministic ranking by task-type weights with cost and latency filters, used by the Router with online lookup for the final pick, falling back to the local ranking | V1-03, V1-07, V1-09, V1-10 | todo |
| V1-09 | Magpie agent plugin in connect-only mode, in a folder of this repository: `magpie.agent` in `package.json` and the agent definition, writing `~/.config/anon/magpie.json`; anon watches and hot-reloads the file; disconnect restores it | V1-02 | todo |
| V1-10 | Direct provider endpoints: generic base URL, API key, protocol, and models per endpoint, with no vendor presets | V1-02 | todo |
| V1-11 | Work items and native Workers: the work item state interface (queued, running, done, failed, timed out), isolated contexts, native sub-agents on picked models, concurrent dispatch under default limits (concurrent Workers with a default between 3 and 5, and turns and a timeout per Worker), and one combined report of results and failures to the Router without stopping its loop ([0010](decisions/0010-worker-guardrails.md)) | V1-04 | todo |
| V1-12 | Reserved v2 interfaces, defined without implementation: channel input and output, and memory hooks in the Router's loop | V1-04 | todo |

### v2: full Super Agent

| ID | Task | Depends on | Status |
| --- | --- | --- | --- |
| V2-01 | `Anon` chat service: WeChat, Lark, and Telegram adapters on the channel interface, QR-code login, event triggers such as @-mentions, and replies to the source channel | v1 | todo |
| V2-02 | Fast-path and slow-path filter for incoming chat messages | V2-01 | todo |
| V2-03 | Long-term memory shared across sessions, with on-demand recall through the memory hooks | v1 | todo |
| V2-04 | Long-task fault tolerance (Watchdog) and collaboration or shared state across Workers where needed | v1 | todo |
| V2-05 | Publish the Magpie plugin to npm and list it in Magpie's plugin market | V1-09 | todo |

V2-05 is not a v2 feature: it can happen whenever the plugin is stable, and is listed here only because it follows v1.

## Checkpoints

Saved when the context window nears capacity or a session is handed off, newest first: commits made, verifications in flight, decisions awaiting the user, and the locations of key files and evidence.

_None yet._
