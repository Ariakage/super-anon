# 0008. v1 scope: the core skeleton first

- Status: Accepted
- Date: 2026-12-11

## Context

The architecture spans two surfaces, two kinds of team members, two model backends, model selection, and memory. The user chose to get the core skeleton working first and to plan the rest in order.

## Decision

- **v1** builds the core skeleton, delivered through the `anon` CLI:
  - the native agent loop;
  - ACP delegation;
  - the model-selection MCP;
  - both model backends: the Magpie integration in connect-only mode ([0003](0003-connect-to-magpie-as-an-agent.md)) and direct provider APIs ([0009](0009-model-access-magpie-first.md)).
- **Next stage**: the `Anon` chat service with WeChat, Lark, and Telegram, and full team dispatch.
- **Not yet scheduled**: long-term memory.

## Consequences

- The task breakdown and its dependencies live in [docs/progress.md](../progress.md).
