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
// The config path is fixed on purpose. This module runs in moejs with only
// a `console` global installed by Magpie (see agentplug's Compile), so it
// cannot read XDG_CONFIG_HOME to conditionalize the path; Magpie would
// expand $VAR in `config` itself, but a variable that is unset must not be
// trusted to expand somewhere safe. Anon's reader instead resolves
// $XDG_CONFIG_HOME/anon/magpie.json first and falls back to this file when
// the XDG one is absent, so both placements work (0003, revised).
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

// Protocol per model, derived from the gateway paths the model natively
// speaks (`native_endpoints` in the catalog entry). Preference order is
// Anthropic Messages first, then the others; a model listing only one
// kind of endpoint uses that kind. When a model lists no endpoints (or
// the catalog carries none), DEFAULT_PROTOCOL applies. To change the
// default, edit this one line: "anthropic-messages" (default),
// "openai-chat", "openai-responses", or "gemini". The gateway translates
// requests between APIs, so any of these reaches any model.
const DEFAULT_PROTOCOL = "anthropic-messages";

function protocolFor(model) {
  const endpoints = Array.isArray(model?.native_endpoints)
    ? model.native_endpoints
    : [];
  const has = (needle) =>
    endpoints.some((path) => typeof path === "string" && path.includes(needle));
  if (has("/messages")) return "anthropic-messages";
  if (has("/chat/completions")) return "openai-chat";
  if (has("/responses")) return "openai-responses";
  if (has("generateContent")) return "gemini";
  return DEFAULT_PROTOCOL;
}

export function connect({ gateway, models }) {
  return {
    baseUrl: gateway?.v1 ?? gateway?.url ?? "",
    apiKey: gateway?.key ?? "",
    models: (models ?? [])
      .filter((model) => typeof model?.id === "string" && model.id.length > 0)
      .map((model) => ({ id: model.id, protocol: protocolFor(model) })),
  };
}
