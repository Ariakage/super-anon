# Magpie agent plugin for anon

This folder is anon's [Magpie](https://github.com/yetone/magpie) agent
plugin, in connect-only mode (see
[0003](../../docs/decisions/0003-connect-to-magpie-as-an-agent.md)). It puts
anon on Magpie's Agents page as a switch, with no model picker: Magpie does
not choose anon's model. Instead Magpie syncs the gateway address, a key
dedicated to anon, and the available model catalog into
`~/.config/anon/magpie.json`. anon's own routing and model selection
([0009](../../docs/decisions/0009-model-access-magpie-first.md)) choose the
model. anon watches `magpie.json` itself while it runs and applies a change
from the next model request; in-flight requests keep the config they
started with. anon never writes that file, and when anon is disconnected in
Magpie, Magpie restores the file to what it held before.

## What is in this folder

- `package.json` — the plugin manifest. Its `magpie.agent` entry names the
  agent module (`./agent.js`). The package name `anon-magpie-agent` is a
  tentative choice for local use; it is `private: true` for now.
- `agent.js` — the agent module Magpie runs (in moejs, in its own process;
  no Node APIs and no imports from outside this plugin). It exports:
  - `agent`, the agent definition: `id` (`anon`), `name`, `bin` (`anon`, the
    command on `PATH` that says anon is installed), `config`
    (`~/.config/anon/magpie.json`, the file Magpie edits; `~` is expanded
    by Magpie), and `format` (`json`). There is deliberately **no `model`
    field**: that is what makes the definition connect-only.
  - `connect({ gateway, models, agent })`, which Magpie calls without a
    model, and again when its model catalog changes. It returns the keys to
    write into `magpie.json`: `baseUrl` (the gateway's `v1` address),
    `apiKey` (anon's dedicated gateway key), and `models` (the id of every
    model Magpie offers).

There is no runtime (provider/Bun) module: because anon watches the file
itself, the plugin is a single agent definition plus its `connect`, as
[0003](../../docs/decisions/0003-connect-to-magpie-as-an-agent.md) records.

### Verified from Magpie's documentation vs. assumed

Verified against the current plugin reference
(<https://usemagpie.ai/docs/plugins#agents>, and Magpie's `agentplug`
source): `package.json` names the agent module with
`"magpie": { "agent": "./agent.js" }`; the module exports an `agent` object
and a `connect` function; leaving `model` out of `agent` makes the row a
switch with no model picker and `connect` is then called without a model —
and such a plugin *must* have a `connect`, which is why this folder has
`agent.js` instead of an inline definition in `package.json`. Also verified:
the documented `agent` fields used above (`id`, `name`, `bin`, `config`,
`format`), that `connect` is given `gateway` (`url`, `v1`, `key`), `models`
(each with an `id`), and `agent` (`id`, `config`), and that it is called
again when Magpie's models change. `connect` here writes each model as
`{id, protocol}`, deriving the protocol from the model's
`native_endpoints` with Anthropic Messages preferred when several are
listed. When a model lists none, the `DEFAULT_PROTOCOL` constant at the
top of `agent.js` applies (default `anthropic-messages`; edit that one
line to change it to `openai-chat`, `openai-responses`, or `gemini`).
Direct endpoints are the other model source
([0009](../../docs/decisions/0009-model-access-magpie-first.md)).

Assumed, not verified: that `anon` is not one of Magpie's built-in agent
ids (a plugin may not reuse one); the minimum Magpie version that supports
connect-only agent plugins (not tested against a Magpie release here —
that remains an open question in 0003). The config folder question is
resolved (0003, revised): this plugin writes the fixed path
`~/.config/anon/magpie.json`, because the plugin module runs in moejs with
only a `console` global installed by Magpie and cannot read
`XDG_CONFIG_HOME` itself. Anon's reader resolves
`$XDG_CONFIG_HOME/anon/magpie.json` first and falls back to
`~/.config/anon/magpie.json` when the XDG file is absent (an existing but
invalid XDG file is an error, not a fall-through), so either placement is
found.

The shape of `magpie.json` itself is also still open in 0003. anon's reader
(`src/runtime/magpie/`) is therefore tolerant: it accepts `baseUrl` (or
`gatewayUrl` / `gateway_url` / `url`), `apiKey` (or `key` / `token`), and
`models` as id strings or objects with `id` (or `name` / `model`) and an
optional `protocol`.

## Install locally

```sh
magpie plugin add ./integrations/magpie
```

(run from the anon repository root; a folder is loaded where it is, nothing
is installed). Then open Magpie's Agents page and switch anon on. There is
no model to pick there: turning the switch on writes
`~/.config/anon/magpie.json`, and turning it off restores that file.

## Publishing

Publishing this package to npm and listing it in Magpie's plugin market
(the Hub) is a later task (V2-05 in `docs/progress.md`); it happens once the
plugin is stable, which is also when the npm package name and the minimum
supported Magpie version get decided.
