# 0004. Select models through an MCP with local scores and online lookup

- Status: Accepted
- Date: 2026-12-11

## Context

Models differ in strength across domains, and in cost and latency. In the architecture sketch, the strong model gets MCP tools such as search and fetch and picks small models by conditions, an MCP lets the model find the model that suits a task, and leaderboard scores feed an MCP search.

## Decision

- anon provides a model-selection MCP, named `model-selector`, that the Router, the strong model, uses to pick a model for each subtask, often a small model ([0005](0005-router-and-workers.md)). The Router prompt says how to use it ([0014](0014-prompt-assembly.md)).
- **Local multi-dimensional scores**: the model registry records, for each model, separate scores on different benchmarks (for example coding, math, reasoning, and SWE-bench) together with conditions such as cost and latency. "Leaderboard" means these per-dimension scores, not one fixed external ranking.
- **The registry** is a user-level JSON file, `~/.config/anon/models.json`, validated against a schema. anon ships no scores; the repository provides an example file only.
- **Ranking**: the MCP ranks candidates deterministically. It weights the score dimensions by task type and filters by conditions such as cost and latency.
- **Online lookup and the final pick**: the Router can use web search tools (MCP Search, fetch) to look up the latest benchmark results for a domain, weighs them against the MCP's ranking, and makes the final pick with its reasons. Models without registry scores rely on online lookup.
- **Fallback**: when online lookup fails or is unavailable, the MCP's ranking from local scores is used alone.
- Model choice belongs to anon's own routing and this MCP; when anon is connected to Magpie, Magpie does not pick the model ([0003](0003-connect-to-magpie-as-an-agent.md)).

## Consequences

- Candidates are the models anon can reach: the catalog Magpie syncs when anon is connected, or the directly configured endpoints ([0009](0009-model-access-magpie-first.md)).
- The ranking is deterministic and can be tested with registry fixtures. The Router's final pick is not, so the Router states its reasons.
- The ranking, the pick, and its reasons are published as events, so every frontend can show why a model was chosen ([0011](0011-headless-runtime-event-stream.md)).
- Online results are untrusted input and are validated before they affect a pick.
- Tests use registry fixtures and lookup doubles instead of the network.

## Open questions

- The task types and their default weights.
- The registry's schema.
- Which search provider backs MCP Search.
- Whether the Router also picks models for ACP Workers, or leaves that to each harness.
