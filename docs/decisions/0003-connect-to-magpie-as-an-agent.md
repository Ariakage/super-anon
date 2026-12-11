# 0003. Connect anon to Magpie as an agent, in connect-only mode

- Status: Accepted
- Date: 2026-12-11

## Context

[Magpie](https://github.com/yetone/magpie) is a local AI gateway, listening on `127.0.0.1:3425` by default, that pools the user's model subscriptions and API keys behind one gateway. Magpie connects an agent to the gateway by editing the agent's own configuration: the endpoint, a key dedicated to that agent, and the model. It records what it set, and when the agent is disconnected it puts back what the agent had before ([agent wiring](https://github.com/yetone/magpie/blob/main/docs/subsystems/agent-wiring.md)). Agents that Magpie has no built-in setup for are added through agent plugins, whose `package.json` declares `magpie.agent` ([plugin reference](https://usemagpie.ai/docs/plugins#agents)).

The first reading of the architecture sketch took "Magpie plugins as agents" to mean plugins running as agents inside anon. The user clarified that anon itself plugs into Magpie as an agent.

## Decision

- anon provides a Magpie agent plugin that follows Magpie's agent plugin specification, so anon appears on Magpie's Agents page.
- anon targets Magpie's connect-only mode first. Magpie does not lock anon to a single model: it syncs the gateway address, a key dedicated to anon, and the available model catalog, and anon's own routing and the model-selection MCP ([0004](0004-model-selection-mcp.md)) choose the model.
- Magpie writes these settings to a file of their own, `~/.config/anon/magpie.json`, never to anon's main configuration, and restores that file when anon is disconnected.
- anon watches `magpie.json` and applies changes while it runs.
- The plugin lives in `integrations/magpie/` in the anon repository ([0013](0013-source-layout.md)) and is developed with anon. Users first add it from that local folder (`magpie plugin add <folder>`). Once it is stable, it is published to npm and listed in Magpie's plugin market (the Hub) through a pull request to [magpie-community/plugins](https://github.com/magpie-community/plugins).
- The integration is part of v1 ([0008](0008-v1-core-skeleton-scope.md)).

## Consequences

- Connect-only is documented in Magpie's plugin reference: an agent definition without `model` turns the agent's row into a switch with no model picker, and Magpie calls the plugin's `connect` without a model. Magpie calls `connect` again when its models change, so `magpie.json` stays current. The request for this mode, [issue #2374](https://github.com/yetone/magpie/issues/2374), was still open on 2026-12-11.
- Because anon watches the file itself, the plugin is a single agent definition and needs no runtime module in Magpie's plugin host.
- anon never writes `magpie.json` and never assumes Magpie has chosen a model.
- Requests through the gateway carry anon's dedicated key, so Magpie attributes their usage to anon.
- The market lists only packages that are already on npm.
- Magpie's catalog is one source of the models anon can reach; direct provider endpoints are the other ([0009](0009-model-access-magpie-first.md)).
- Tests check what the plugin's `connect` returns and how anon reloads `magpie.json`, and use a gateway double instead of a running Magpie.

## Open questions

- The keys and shape of `magpie.json`.
- How hot reload treats requests in flight and an invalid file. Proposed: a change applies from the next model request, and an invalid file is reported while the last valid settings stay in use.
- Whether anon's configuration folder follows `XDG_CONFIG_HOME`, and how the plugin finds the folder then.
- The plugin's npm package name.
- The minimum Magpie version anon supports, recorded once the plugin is tested against a release.

## References

- Repository: https://github.com/yetone/magpie
- Documentation: https://usemagpie.ai/docs/start
- Agent wiring: https://github.com/yetone/magpie/blob/main/docs/subsystems/agent-wiring.md
- Plugin reference (agents): https://usemagpie.ai/docs/plugins#agents
- Integrating an app: https://github.com/yetone/magpie/blob/main/docs/integrating.md
- Community plugins: https://github.com/magpie-community/plugins
- Agent plugin examples: https://github.com/topics/magpie-agent
- Connect-only request: https://github.com/yetone/magpie/issues/2374
