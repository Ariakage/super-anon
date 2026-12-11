# 0005. A strong model dispatches a small team

- Status: Accepted
- Date: 2026-12-11

## Context

In the architecture sketch, a strong model, triggered for example by an @-mention, dispatches a small team, and the team's result goes back to the source channel. The user first listed three kinds of members, including Magpie plugin agents. After clarifying that anon connects to Magpie as an agent rather than running Magpie plugins ([0003](0003-connect-to-magpie-as-an-agent.md)), the team keeps two kinds.

## Decision

- A strong model leads. For each task it dynamically dispatches a small team and collects the result.
- Team members mix two kinds:
  - native sub-agents: anon's own loop running on selected models ([0004](0004-model-selection-mcp.md));
  - third-party harnesses over ACP ([0002](0002-delegate-over-acp.md)).
- When the task came from a chat channel, the result goes back to that channel ([0006](0006-cli-and-chat-service-surfaces.md)).

## Consequences

- Dispatch needs one contract across both kinds for start, cancellation, timeout, and result collection.
- An agent that is connected to Magpie and speaks ACP joins as an ACP harness; it is not a separate kind.
- Full team dispatch is scheduled for the stage after v1 ([0008](0008-v1-core-skeleton-scope.md)).

## Open questions

- Team size limits and budgets.
- How the strong model splits work and merges results.
- How member results are checked before they are returned.
