# 0009. Reach models through Magpie first, with direct provider endpoints as an alternative

- Status: Accepted
- Date: 2026-12-11

## Context

anon needs models for the Router, for native Workers, and for model selection. Magpie ([0003](0003-connect-to-magpie-as-an-agent.md)) already pools a user's subscriptions and keys behind a local gateway, but not every user runs Magpie.

## Decision

- Magpie comes first: when anon is connected to Magpie, it sends model requests through the Magpie gateway with its dedicated key and chooses among the models in the catalog Magpie syncs.
- When anon is not connected to Magpie, users configure provider endpoints directly. Each endpoint is generic: a base URL, an API key, the protocol it speaks, and the models to use. anon ships no vendor presets.
- The model access layer adapts to several protocols: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini. The Magpie gateway serves all four.
- Both backends are part of v1 ([0008](0008-v1-core-skeleton-scope.md)).

## Consequences

- The model access layer has one interface, with an adapter per protocol and two backends: the Magpie gateway and direct endpoints.
- The model registry and the model-selection MCP ([0004](0004-model-selection-mcp.md)) work on the models reachable through either backend.
- Tests use model doubles for every protocol adapter and both backends.

## Open questions

- How anon picks the protocol for each gateway model, for example by preferring the model's native endpoint, which Magpie lists in its catalog.
- Whether directly configured endpoints stay available while anon is connected to Magpie.
