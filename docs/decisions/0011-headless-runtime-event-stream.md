# 0011. Headless runtime with an event stream and a Session API

- Status: Accepted
- Date: 2026-12-11

## Context

anon has several frontends: the CLI, the TUI, the WebUI, and, in v2, the chat channels ([0006](0006-surfaces.md)). If the core rendered output for any of them, every new frontend would mean changes to the core.

## Decision

- The runtime in `src/runtime/` is headless. It holds the Router, the Workers, model access, tools, model selection, and prompt assembly, and contains no terminal, browser, or HTTP code.
- The runtime exposes its state through two interfaces only:
  - a structured **event stream**;
  - a **Session API**: create and list sessions, send a message, cancel, read a session's state, and subscribe to its events.
- Every event carries the session id, a sequence number, a timestamp, and its type; Worker events also carry the work item id. Events cover at least:
  - session lifecycle;
  - Router decisions, such as how a task is split and what is dispatched;
  - model selection results: the ranking, the pick, and its reasons ([0004](0004-model-selection-mcp.md));
  - the Worker lifecycle: queued, started, streamed output, completed, failed, and timed out ([0005](0005-router-and-workers.md), [0010](0010-worker-guardrails.md));
  - the Router's streamed answer.
- The event and Session API types live in `src/protocol/` ([0013](0013-source-layout.md)), shared by the runtime, the local service, and every client.
- The CLI, the TUI, the WebUI, and the v2 chat channels are thin frontends. They consume the same event stream and call the same Session API, through the local service ([0012](0012-resident-local-service.md)).

## Consequences

- A new frontend needs no change to the runtime.
- The runtime can be tested without a terminal, a browser, or a network.
- Once frontends depend on the event types, changing them is a contract change: update the protocol, the clients, and the docs together.
- A test enforces the import boundaries ([0013](0013-source-layout.md)).

## Open questions

- The full event schema.
- Whether a client that reconnects can replay events after a given sequence number.
- How the protocol is versioned.
