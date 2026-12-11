// Magpie agent definition for anon (see docs/decisions/0003 in the anon
// repository). Per Magpie's plugin reference (https://usemagpie.ai/docs/plugins#agents):
// "magpie": { "agent": "./agent.js" } in package.json names this module, which
// exports the `agent` definition and a `connect` function. This module runs
// in moejs inside Magpie's process: no Node APIs, no imports from outside
// this plugin, and `connect` must finish quickly.
//
// Connect-only: `agent` deliberately has NO `model` field. Magpie then shows
// anon as a switch with no model picker and calls `connect` without a model
// (and again when its model catalog changes). anon itself chooses the model
// (0004, 0009); Magpie only syncs the gateway address, anon's dedicated key,
// and the model catalog into ~/.config/anon/magpie.json, and restores that
// file on disconnect. anon watches the file itself, so this package needs no
// runtime (Bun/provider) module in Magpie's plugin host.
//
// Fields used are only the ones the plugin reference documents for the agent
// export: `id`, `name`, `bin`, `config`, and `format`. `prefix` is omitted
// because it is only written before a model id Magpie writes, and there is
// no such id in connect-only mode.

export const agent = {
  id: "anon",
  name: "Anon",
  bin: "anon",
  config: "~/.config/anon/magpie.json",
  format: "json",
};

export function connect({ gateway, models }) {
  return {
    baseUrl: gateway?.v1 ?? gateway?.url ?? "",
    apiKey: gateway?.key ?? "",
    models: (models ?? [])
      .map((model) => model?.id)
      .filter((id) => typeof id === "string" && id.length > 0),
  };
}
