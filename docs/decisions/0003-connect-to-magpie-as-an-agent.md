# 0003. Connect anon to Magpie as an agent, in connect-only mode

- Status: Accepted
- Date: 2026-12-11

## Context

[Magpie](https://github.com/yetone/magpie) is a local AI gateway, listening on `127.0.0.1:3425` by default, that pools the user's model subscriptions and API keys behind one gateway. Magpie connects an agent to the gateway by editing the agent's own configuration: the endpoint, a key dedicated to that agent, and the model. It records what it set, and when the agent is disconnected it puts back what the agent had before ([agent wiring](https://github.com/yetone/magpie/blob/main/docs/subsystems/agent-wiring.md)). Agents that Magpie has no built-in setup for are added through agent plugins, whose `package.json` declares `magpie.agent` ([plugin reference](https://usemagpie.ai/docs/plugins#agents)).

The first reading of the architecture sketch took "Magpie plugins as agents" to mean plugins running as agents inside anon. The user clarified that anon itself plugs into Magpie as an agent.

## Decision

- anon provides a Magpie agent plugin that follows Magpie's agent plugin specification, so anon appears on Magpie's Agents page.
- Users add it from local JSON configuration or pull it from the Hub.
- anon targets Magpie's connect-only mode first. Magpie does not lock anon to a single model: it syncs the gateway address, a key dedicated to anon, and the available model catalog, and anon's own routing and the model-selection MCP ([0004](0004-model-selection-mcp.md)) choose the model.
- Configuration writes are reversible, and disconnecting restores anon's previous configuration.
- The integration is part of v1 ([0008](0008-v1-core-skeleton-scope.md)).

## Consequences

- Connect-only is documented in Magpie's plugin reference: an agent definition without `model` turns the agent's row into a switch with no model picker, and Magpie calls the plugin's `connect` without a model. The request for it, [issue #2374](https://github.com/yetone/magpie/issues/2374), was still open on 2026-12-11.
- anon never assumes Magpie has chosen a model for it, and picks up a changed model catalog when Magpie syncs it again.
- Requests through the gateway carry anon's dedicated key, so Magpie attributes their usage to anon.
- anon keeps the keys Magpie writes intact, so that disconnecting can restore the previous configuration.
- Magpie's catalog is one source of the models anon can reach; direct provider APIs are the other ([0009](0009-model-access-magpie-first.md)).
- Tests check what the plugin's `connect` returns, and use a gateway double instead of a running Magpie.

## Open questions

- The anon configuration file that Magpie writes: its path, format, and keys, and whether anon reloads it while running or at the next start.
- Which Hub the plugin is published to, and under which package name.
- Whether the plugin needs a runtime part (a Bun module as the package's `main`) beyond its single-file agent definition.
- The minimum Magpie version anon supports.

## References

- Repository: https://github.com/yetone/magpie
- Documentation: https://usemagpie.ai/docs/start
- Agent wiring: https://github.com/yetone/magpie/blob/main/docs/subsystems/agent-wiring.md
- Plugin reference (agents): https://usemagpie.ai/docs/plugins#agents
- Community plugins: https://github.com/magpie-community/plugins
- Agent plugin examples: https://github.com/topics/magpie-agent
- Connect-only request: https://github.com/yetone/magpie/issues/2374
