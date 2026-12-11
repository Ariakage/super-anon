# 0003. Connect anon to Magpie as an agent, in connect-only mode

- Status: Accepted
- Date: 2026-12-11
- Revised: 2026-12-11 (plugin module shape and config path resolution)

## Context

[Magpie](https://github.com/yetone/magpie) is a local AI gateway, listening on `127.0.0.1:3425` by default, that pools the user's model subscriptions and API keys behind one gateway. Magpie connects an agent to the gateway by editing the agent's own configuration: the endpoint, a key dedicated to that agent, and the model. It records what it set, and when the agent is disconnected it puts back what the agent had before ([agent wiring](https://github.com/yetone/magpie/blob/main/docs/subsystems/agent-wiring.md)). Agents that Magpie has no built-in setup for are added through agent plugins, whose `package.json` declares `magpie.agent` ([plugin reference](https://usemagpie.ai/docs/plugins#agents)).

The first reading of the architecture sketch took "Magpie plugins as agents" to mean plugins running as agents inside anon. The user clarified that anon itself plugs into Magpie as an agent.

## Decision

- anon provides a Magpie agent plugin that follows Magpie's agent plugin specification, so anon appears on Magpie's Agents page. In `package.json`, `magpie.agent` is a string path to a module (`agent.js` in `integrations/magpie/`) that exports an `agent` object and a `connect` function; the module runs in moejs inside Magpie's process, with no Node APIs and no imports from outside the plugin.
- anon targets Magpie's connect-only mode first: the `agent` object has no `model` key, so the Agents row is a switch with no model picker and Magpie calls `connect` without a model (a connect-only plugin must have `connect`). Magpie does not lock anon to a single model: `connect` returns the gateway address, a key dedicated to anon, and the available model ids, and anon's own routing and the model-selection MCP ([0004](0004-model-selection-mcp.md)) choose the model.
- Magpie writes these settings to the file named by `agent.config`, `~/.config/anon/magpie.json`, never to anon's main configuration, and restores that file when anon is disconnected. The keys `connect` writes — `baseUrl`, `apiKey`, and `models` as `{id, protocol}` entries (protocol derived from each model's `native_endpoints`, Anthropic Messages preferred and the configured default when none are listed) — are the canonical shape of that file; anon's reader also accepts documented aliases (`gatewayUrl`/`url`, `key`, bare id strings) for forward compatibility.
- Path resolution: the plugin cannot conditionalize the path on `XDG_CONFIG_HOME`, because its moejs module has no environment access (Magpie installs only a `console` global for agent modules), and having Magpie expand an unset `$VAR` in `config` is not a safe path. So `agent.config` is fixed at `~/.config/anon/magpie.json`. Anon resolves `$XDG_CONFIG_HOME/anon/magpie.json` first and falls back to `~/.config/anon/magpie.json` when the XDG file is absent (an existing but invalid XDG file is an error, not a fall-through), so either placement is found.
- anon watches `magpie.json` and applies changes while it runs.
- The plugin lives in `integrations/magpie/` in the anon repository ([0013](0013-source-layout.md)) and is developed with anon. Users first add it from that local folder (`magpie plugin add <folder>`). Once it is stable, it is published to npm and listed in Magpie's plugin market (the Hub) through a pull request to [magpie-community/plugins](https://github.com/magpie-community/plugins).
- The integration is part of v1 ([0008](0008-v1-core-skeleton-scope.md)).

## Consequences

- Connect-only is documented in Magpie's plugin reference: an agent definition without `model` turns the agent's row into a switch with no model picker, and Magpie calls the plugin's `connect` without a model. Magpie calls `connect` again when its models change, so `magpie.json` stays current. The request for this mode, [issue #2374](https://github.com/yetone/magpie/issues/2374), was still open on 2026-12-11 when this record was first written.
- Revised finding (2026-12-11, verified against the plugin reference and `internal/agentplug`): the earlier statement that the plugin needs no runtime module was wrong in form. The `agent.js` module is a runtime module, but it runs in moejs in Magpie's process — not in the Bun plugin host — with no Node APIs, no imports from outside the plugin, and a short time limit on `connect`. It returns plain JSON (the keys above); it is not loaded as a provider plugin, and the package has no `main`. Anon watches the file itself, so no further module is needed on anon's side.
- anon never writes `magpie.json` and never assumes Magpie has chosen a model.
- Requests through the gateway carry anon's dedicated key, so Magpie attributes their usage to anon.
- The market lists only packages that are already on npm.
- Magpie's catalog is one source of the models anon can reach; direct provider endpoints are the other ([0009](0009-model-access-magpie-first.md)).
- Tests check what the plugin's `connect` returns and how anon reloads `magpie.json`, and use a gateway double instead of a running Magpie.

## Open questions

- The plugin's npm package name (tentatively `anon-magpie-agent`, `private: true` until publication in V2-05).
- The minimum Magpie version anon supports, recorded once the plugin is tested against a release.

Resolved by the revision above:

- The keys and shape of `magpie.json`: defined by anon's own `connect` (`baseUrl`, `apiKey`, `models` as `{id, protocol}` with the protocol derived from `native_endpoints`, Anthropic Messages preferred/default); the reader tolerates aliases.
- How hot reload treats requests in flight and an invalid file: implemented in V1-09 as proposed — a change applies from the next consumer read, and an invalid file is reported while the last valid settings stay in use.
- Whether anon's configuration folder follows `XDG_CONFIG_HOME`: the plugin writes the fixed canonical path; the runtime resolves the XDG path first and falls back to the canonical one.

## References

- Repository: https://github.com/yetone/magpie
- Documentation: https://usemagpie.ai/docs/start
- Agent wiring: https://github.com/yetone/magpie/blob/main/docs/subsystems/agent-wiring.md
- Plugin reference (agents): https://usemagpie.ai/docs/plugins#agents
- Integrating an app: https://github.com/yetone/magpie/blob/main/docs/integrating.md
- Community plugins: https://github.com/magpie-community/plugins
- Agent plugin examples: https://github.com/topics/magpie-agent
- Connect-only request: https://github.com/yetone/magpie/issues/2374
