# 0017. Model admin API and per-run settings reload

- Status: Accepted
- Date: 2026-12-11

## Context

Model configuration — which model the Router runs on, reasoning effort
per model or by default, and per-model benchmark scores/tags in the
registry (0004) — initially lived only in hand-edited JSON files read
once at composition time. Users need to adjust these at runtime (from
the TUI now, the WebUI later) without restarting `anon serve` or
editing files by hand.

## Decision

- **Files stay the source of truth**: `~/.config/anon/settings.json`
  (Router model, default effort, per-model effort overrides) and
  `~/.config/anon/models.json` (registry entries incl. `tags` and
  per-model `effort`), both strictly validated and written atomically.
- **Admin API on `anon serve`**: Bearer-guarded `GET/PUT
  /admin/settings` and `GET/PUT/DELETE /admin/models[/:id]` (the V1-16
  client contract extended additively). Validation errors map to
  `400 invalid_request` with field-level issues only.
- **Hot reload per run**: the composed runner re-reads settings and
  the registry at the start of every run from disk (when paths are
  configured), so admin writes apply to the next run with no restart.
  Effort resolution precedence: `settings.modelEfforts[model]` →
  registry entry `effort` → `settings.defaultEffort` → unset.
- **Shared wire types** (`ReasoningEffort`, `ModelEntry`,
  `AnonSettings`) live in `src/protocol/models.ts` so the runtime,
  server, client, and every frontend use one shape (0013).
- **Effort plumbing**: `ModelRequest.effort` maps per protocol —
  Chat `reasoning_effort`, Responses `reasoning.effort`, Anthropic
  `output_config.effort`, Gemini `thinkingConfig.thinkingLevel`
  (xhigh/max collapse to high).

## Consequences

- The TUI popups (`/model`, `/settings`, `/models`) and quick commands
  (`/effort`, `/tag`, `/score`) are thin clients of this API; nothing
  model-related is configured only in the TUI process.
- When the backend migrates to Elysia (0015), these routes port
  directly and gain Eden Treaty typing for free.
- Settings/registry edits are next-run-effective, not mid-run: a run
  in flight keeps the model/effort it started with.
