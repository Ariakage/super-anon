# 0019. Named ACP harnesses in settings, deny-by-default permissions

- Status: Accepted
- Date: 2026-12-11

## Context

ACP dispatch ([0002](0002-delegate-over-acp.md)) was implemented with a
generic runner but no configuration source: the default composition
registered no ACP runner, so `kind: "acp"` subtasks always failed
per-item. Harnesses also issue permission requests for tool use; the
runner's default answer is deny, which silently neuters tool-heavy
harnesses (e.g. OpenCode, Pi, DSH) unless a policy is configured.

## Decision

- **Named harness table in `settings.json`**: `acpHarnesses` maps a
  name to `{ command: string[], cwd?, permission?: "deny" | "allow" }`,
  validated like the rest of settings (0017). Example:
  `{ "codex": { "command": ["codex-acp"], "permission": "allow" } }`.
  No vendor presets are shipped; the user writes the commands for the
  harnesses they trust on their machine.
- **Selection by name**: a subtask with `kind: "acp"` and `harness:
  "<name>"` runs on that named runner; an unconfigured name fails that
  item with a clear error and never silently falls back to a different
  harness. Unnamed ACP subtasks use the composition's single injected
  ACP runner, if any.
- **Permissions deny by default**: each harness's `permission` field
  defaults to `deny`. `allow` auto-approves permission requests (the
  runner still prefers least-privilege `allow_once` over
  `allow_always`). Configuring a harness with `allow` is the user's
  explicit trust decision for that binary.
- **Hot reload**: harness entries are part of settings, which the
  composed runner re-reads per run (0017), so adding/editing a harness
  applies to the next run without a restart. Runners spawn the harness
  process per work item, so there is no pooled state to invalidate.

## Consequences

- Any ACP v1 harness (OpenCode `opencode acp`, Pi via `pi-acp`, DSH
  `--profile acp`, Codex, Antigravity, Gemini) is dispatchable by
  writing one settings entry; live acceptance for Codex and
  Antigravity is recorded in the progress checkpoints.
- A wrong or missing harness name degrades to a per-item failure in
  the combined dispatch result — the Router still completes with the
  other Workers' results (0010).
- Permission `allow` is powerful (the harness runs tools unattended):
  it is per-harness opt-in only, never a global default.
