# 0004. Select models through an MCP with local scores and online lookup

- Status: Accepted
- Date: 2026-12-11

## Context

Models differ in strength across domains, and in cost and latency. In the architecture sketch, the strong model gets MCP tools such as search and fetch and picks small models by conditions, an MCP lets the model find the model that suits a task, and leaderboard scores feed an MCP search.

## Decision

- anon provides a model-selection MCP that the strong model uses to find the model, often a small model, best suited to the current task.
- **Local multi-dimensional scores**: the model registry records, for each model, separate scores on different benchmarks (for example coding, math, reasoning, and SWE-bench) together with conditions such as cost and latency. "Leaderboard" means these per-dimension scores, not one fixed external ranking.
- **Online lookup**: the strong model can also use web search tools (MCP Search, fetch) to look up the latest benchmark results for a domain at run time.
- Candidates are ranked on the local scores and the online results together.
- Model choice belongs to anon's own routing and this MCP; when anon is connected to Magpie, Magpie does not pick the model ([0003](0003-connect-to-magpie-as-an-agent.md)).

## Consequences

- Candidates are the models anon can reach: the catalog Magpie syncs when anon is connected, or the directly configured providers ([0009](0009-model-access-magpie-first.md)).
- Online results are untrusted input and are validated before they affect a ranking.
- Tests use registry fixtures and lookup doubles instead of the network.

## Open questions

- The registry's file format and location.
- Whether the MCP or the strong model combines local and online scores, and how they are weighted.
- What happens when online lookup fails or is unavailable.
- Which search provider backs MCP Search.
- How the selected model is used in v1: switching the current loop's model, or running a native sub-agent on it.
