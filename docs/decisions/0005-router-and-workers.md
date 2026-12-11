# 0005. Router and Workers

- Status: Accepted
- Date: 2026-12-11

## Context

In the architecture sketch, a strong model, triggered for example by an @-mention, dispatches a small team, and the team's result goes back to the source channel. An earlier version of this record placed full team dispatch after v1. The user then confirmed a two-layer Router and Worker design, delivered in stages, with lightweight concurrent dispatch already in v1.

## Decision

- **Router**: the strong model leads the main loop. It splits a task into subtasks, picks a model for each through the `model-selector` MCP ([0004](0004-model-selection-mcp.md)), dispatches the subtasks to Workers, and merges their reports into the answer.
- **Workers** are of two kinds:
  - native sub-agents: anon's own loop running on the model the Router picked;
  - third-party harnesses over ACP ([0002](0002-delegate-over-acp.md)).
- **Work items**: each Worker gets its own work item with an isolated context.
- In v1:
  - the Router can run several independent Workers concurrently;
  - Workers execute on their own, never reply to the user directly, do not communicate with each other, and do not dispatch other Workers;
  - each Worker reports back to the Router in a compact structured format: a summary, artifacts, and errors or blockers ([0014](0014-prompt-assembly.md));
  - the Router merges the reports and answers.
- In v2: long-task fault tolerance, such as a Watchdog that monitors Workers, and collaboration or shared state across Workers where needed.
- The Router's decisions and the Worker lifecycle are published as events ([0011](0011-headless-runtime-event-stream.md)).

## Consequences

- Both Worker kinds sit behind one contract for start, cancellation, timeout, and result reporting.
- Limits on concurrency, turns, and time, partial-failure handling, and live Worker status follow [0010](0010-worker-guardrails.md).
- When a task comes from a chat channel in v2, the Router's answer goes back to that channel ([0006](0006-surfaces.md)).

## Open questions

- How the Router splits work, and how it checks and merges Worker reports.
- What a work item records, beyond the task and its isolated context.
