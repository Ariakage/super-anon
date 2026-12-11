# 0020. Multi-page WebUI console; channels admin API with write-only secrets

- Status: Accepted
- Date: 2026-12-11

## Context

The WebUI was a single chat screen. Configuring models meant the TUI
popups or hand-edited JSON, chat channels (`channels.json`, 0016) had
no UI at all, and there was no way to see how the Router actually
picks Worker models. Two latent issues surfaced while adding these
pages: the Elysia settings schema (backend migration) silently
stripped `acpHarnesses`/`watchdog` keys on `PUT /admin/settings`, and
the channels config validator lived in the channels zone, which the
server zone may not import (0013 boundaries).

## Decision

- **Single-source channels config in the protocol zone**:
  `src/protocol/channels.ts` owns the wire types, validator, error,
  and the secret-free status projection. `src/channels/config.ts`
  keeps filesystem load/save for `anon channels` and re-exports the
  protocol surface; the server implements the same small atomic-save
  pattern against the protocol parser. Import boundaries unchanged.
- **Admin channels API**: `GET /admin/channels` returns only
  configured flags, allowlists, region, and the app-id tail — secrets
  never leave the server. `PUT /admin/channels` validates, merges
  (a present section with a blank secret keeps the stored secret;
  omitted sections are removed), and writes mode `0600` atomically.
  Changes apply when `anon channels` next starts (adapters read the
  file at startup, 0016).
- **Settings schema completed**: `acpHarnesses` and `watchdog` are
  accepted by `PUT /admin/settings` again, so TUI/WebUI saves no
  longer strip them.
- **WebUI becomes a small console** with a navigation rail: Home
  (cards + live wiring summary), Chat (unchanged behavior), Models
  (Router model/effort plus per-model registry parameters: tags,
  effort, benchmarks, cost), Routing (live routing graph from You
  through the Router and the model selector to the models and their
  Workers, with per-model state, streamed output on the active edges
  and nodes, and a live event feed, plus the recent `model.selection`
  feed with ranking scores — the view model now retains selections,
  decisions, and feed entries), and Channels (Telegram/Lark forms
  with write-only secret fields).

## Consequences

- Channel credentials can be entered entirely in the browser on
  loopback; the token-protected, loopback-only service plus `0600`
  file mode bound the exposure (0012).
- The routing page makes picker behavior observable without logs,
  which also documents the effective-effort precedence in the UI.
- The protocol zone now carries one feature's validator; if more
  zones need shared validation, prefer keeping pure parsers there
  and I/O in the owning zone.
