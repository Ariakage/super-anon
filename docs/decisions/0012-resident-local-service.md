# 0012. A resident local service, with every frontend as a client

- Status: Accepted
- Date: 2026-12-11

## Context

The WebUI must show sessions as they run, including one started from the TUI, and the frontends must all consume the same event stream ([0011](0011-headless-runtime-event-stream.md)). The user chose a resident service over running the runtime inside each frontend's process.

## Decision

- `anon serve` is a resident local service that hosts the runtime. It exposes the Session API over HTTP and the event stream over WebSocket, built on Bun's built-in `Bun.serve`.
- The CLI, the TUI, and the WebUI are clients of this service, and the v2 chat channels connect the same way. The service also serves the WebUI's pages.
- Security:
  - the service listens on `127.0.0.1` only;
  - each start generates a random token, which every HTTP and WebSocket request must carry; the browser receives it when anon opens the WebUI;
  - the service checks the `Host` and `Origin` headers of every request, so that a web page cannot reach it through the browser (DNS rebinding, cross-site WebSocket);
  - the token never appears in logs.
- The service is part of the first v1 milestone, because the CLI and the TUI need it ([0008](0008-v1-core-skeleton-scope.md)).

## Consequences

- Several frontends can follow one session at once.
- v1 handles the service's lifecycle: starting it, choosing its port, a single instance per user, and cleaning up after a crash.
- Sessions live in the service, so a frontend can exit and come back to a running session.
- Access from other machines is not supported.
- Request logs must never contain the token. Because WebSocket authentication travels in the `?token=` query parameter (the V1-16 client contract), the service strips or redacts the query string before logging any request path, and never logs the token in any form. This binds the V1-15 implementation.
- Tests cover token checks, `Host` and `Origin` checks, and the API contract, against a service bound to a test port.

## Open questions

- Whether the CLI and the TUI start the service when it is not running.
- How local clients find the service's port and token — resolved: the service writes a user-only (`0600`) state file (`$XDG_CONFIG_HOME/anon/server.json`, else `~/.config/anon/server.json`) holding pid/port/token, and same-user clients discover it from there (`src/client/discovery.ts`); the token in that file is never logged.
- Whether the service stops when idle, and what happens to running sessions when it stops.
