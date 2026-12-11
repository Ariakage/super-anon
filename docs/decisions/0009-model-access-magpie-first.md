# 0009. Reach models through Magpie first, with direct provider APIs as an alternative

- Status: Accepted
- Date: 2026-12-11

## Context

anon needs models for its own loop, for native sub-agents, and for model selection. Magpie ([0003](0003-connect-to-magpie-as-an-agent.md)) already pools a user's subscriptions and keys behind a local gateway, but not every user runs Magpie.

## Decision

- Magpie comes first: when anon is connected to Magpie, it sends model requests through the Magpie gateway with its dedicated key and chooses among the models in the catalog Magpie syncs.
- When anon is not connected to Magpie, users can configure provider API keys directly.
- Both backends are part of v1 ([0008](0008-v1-core-skeleton-scope.md)).

## Consequences

- The model access layer has one interface with two backends: the Magpie gateway and direct provider APIs.
- The model registry and the model-selection MCP ([0004](0004-model-selection-mcp.md)) work on the models reachable through either backend.
- Tests use model doubles for both backends.

## Open questions

- Which of the gateway's compatible APIs anon speaks.
- Which providers anon supports directly in v1.
- Whether directly configured providers stay available while anon is connected to Magpie.
