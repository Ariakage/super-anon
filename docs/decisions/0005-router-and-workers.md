# 0005. Router and Workers

- Status: Accepted
- Date: 2026-12-11

## Context

In the architecture sketch, a strong model, triggered for example by an @-mention, dispatches a small team, and the team's result goes back to the source channel. An earlier version of this record placed full team dispatch after v1. The user then confirmed a two-layer Router and Worker design, delivered in stages, with lightweight concurrent dispatch already in v1.

## Decision

- **Router**: the strong model leads the main loop. It splits a task into subtasks, picks a model for each through the model-selection MCP ([0004](0004-model-selection-mcp.md)), dispatches the subtasks to Workers, and merges their reports into the answer.
- **Workers** are of two kinds:
  - native sub-agents: anon's own loop running on the model the Router picked;
  - third-party harnesses over ACP ([0002](0002-delegate-over-acp.md)).
- **Work items**: each Worker gets its own work item with an isolated context.
- In v1:
  - the Router can run several independent Workers concurrently;
  - Workers execute on their own, never reply to the user directly, and do not communicate with each other;
  - each Worker reports its result back to the Router, which merges the results and answers.
- In v2: long-task fault tolerance, such as a Watchdog that monitors Workers, and collaboration or shared state across Workers where needed.
- v1 defines the work item state interface that v2 builds on, but implements only the dispatch-and-report loop ([0008](0008-v1-core-skeleton-scope.md)).

## Consequences

- Both Worker kinds sit behind one contract for start, cancellation, timeout, and result reporting.
- Concurrency needs limits: how many Workers run at once, and the budget each may spend.
- A failed or cancelled Worker reports that to the Router instead of disappearing, and the Router decides what to do next.
- When a task comes from a chat channel in v2, the Router's answer goes back to that channel ([0006](0006-cli-and-chat-service-surfaces.md)).

## Open questions

- Default limits on concurrent Workers and on each Worker's budget.
- How the Router splits work, and how it checks and merges Worker reports.
- What a work item records, beyond the task and its isolated context.
