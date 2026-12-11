# 0008. Scope: v1 core loop, v2 full Super Agent

- Status: Accepted
- Date: 2026-12-11

## Context

The architecture spans two surfaces, a Router with two kinds of Workers, two model backends, model selection, and memory. The user chose to get the core working first and deliver the rest in stages. Earlier versions of this record, from the same day, placed team dispatch after v1 and left direct provider APIs out of v1; both moved into v1.

## Decision

- **v1, a lightweight local loop with concurrent Workers**, delivered through the `anon` CLI:
  - the Router, the strong model's main loop ([0005](0005-router-and-workers.md));
  - the model-selection MCP ([0004](0004-model-selection-mcp.md));
  - concurrent, independent Workers: native sub-agents and third-party harnesses over ACP ([0002](0002-delegate-over-acp.md)), each with an isolated work item, reporting back to the Router;
  - Worker guardrails: limits on concurrency, turns, and time, partial-failure handling, and live status in the CLI ([0010](0010-worker-guardrails.md));
  - both model backends: Magpie in connect-only mode ([0003](0003-connect-to-magpie-as-an-agent.md)) and direct provider endpoints ([0009](0009-model-access-magpie-first.md)).
- **v1 also defines, without implementing, the interfaces v2 builds on**: work item state, channel input and output, and memory hooks.
- **v2, the full Super Agent**:
  - the `Anon` chat service on WeChat, Lark, and Telegram, with QR-code login, event triggers, a fast-path and slow-path filter, and results returned to the source channel ([0006](0006-cli-and-chat-service-surfaces.md));
  - long-term memory shared across sessions, with on-demand recall ([0007](0007-shared-long-term-memory.md));
  - long-task fault tolerance, such as a Watchdog, and collaboration or shared state across Workers where needed ([0005](0005-router-and-workers.md)).

## Consequences

- The task breakdown and its dependencies live in [docs/progress.md](../progress.md).
- v1 keeps the reserved interfaces clean and builds no v2 behavior behind them.
