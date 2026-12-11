# 0006. Surfaces: CLI, TUI, WebUI, and the v2 chat service

- Status: Accepted
- Date: 2026-12-11

## Context

The architecture sketch has chat platforms (WeChat, Lark, Telegram) as entry points, sends results back to WeChat and other source channels, and shows two forms on its right side: "Anon" and "CLI: anon". The user later added an interactive terminal UI and a local web UI.

## Decision

Every surface is a thin frontend: a client of the resident local service ([0012](0012-resident-local-service.md)) that consumes the event stream and calls the Session API ([0011](0011-headless-runtime-event-stream.md)).

- **`anon` CLI**: one-shot commands with line-based output. While Workers run, it prints each Worker's status ([0010](0010-worker-guardrails.md)).
- **TUI**: an interactive conversation in the terminal that shows concurrent Workers' status and streamed output clearly.
- **WebUI**: a local management and chat interface in the browser, served by the local service. It shows the current session and each concurrent Worker live, with its kind (native sub-agent or ACP), state, model, and elapsed time, and the user can start a conversation from it.
- **`Anon` chat service**, in v2: a resident bot service on WeChat, Lark (Feishu), and Telegram.
  - It is connected to chats or added to groups, and is triggered by events such as an @-mention.
  - Accounts connect through QR-code login or similar methods.
  - Incoming messages pass a two-level filter: a fast path and a slow path.
  - Results go back to the channel the request came from.

Phasing ([0008](0008-v1-core-skeleton-scope.md)): the CLI and a basic TUI in the first v1 milestone, the WebUI in the second, the chat service in v2.

## Consequences

- The runtime does not depend on any surface ([0013](0013-source-layout.md)).
- Chat messages are untrusted input, and anyone in a group can @-mention the bot.

## Open questions

- The command layout, for example whether `anon` without arguments opens the TUI and which command opens the WebUI.
- What the fast path and the slow path each handle, and how a message is sorted between them.
- Who may trigger what in group chats.
- Each platform's integration method (official bot or app APIs, or logging in an account by QR code) and its terms of use.
- How chats and groups map to anon sessions.
