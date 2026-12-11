# 0001. Standalone harness and Super Agent on equal footing

- Status: Accepted
- Date: 2026-12-11

## Context

anon needs to work on tasks itself and also coordinate other agents. The first draft of AGENTS.md made anon's own agent loop the primary path and treated delegation as an extension. When reviewing the architecture sketch, the user clarified that the two carry equal weight.

## Decision

anon has two modes on equal footing:

- **Standalone harness**: anon runs its own agent loop, calling models, executing tools, and feeding results back to the model until the task ends.
- **Super Agent**: a strong-model Router dispatches Workers, which are native sub-agents and third-party harnesses over ACP ([0002](0002-delegate-over-acp.md), [0005](0005-router-and-workers.md)).

Neither mode is a fallback for the other.

## Consequences

- Shared parts (model access, tools, model selection, memory) serve both modes, not just the loop.
- The Router's loop without Workers is the standalone harness, so both modes share one loop.
- v1 includes both modes: the Router's loop and lightweight concurrent dispatch to Workers ([0008](0008-v1-core-skeleton-scope.md)).
- AGENTS.md describes the two modes as equals.
