# 0006. Two surfaces: the anon CLI and the Anon chat service

- Status: Accepted
- Date: 2026-12-11

## Context

The architecture sketch has chat platforms (WeChat, Lark, Telegram) as entry points, sends results back to WeChat and other source channels, and shows two forms on its right side: "Anon" and "CLI: anon".

## Decision

- **`anon` CLI**: the terminal surface, used interactively or through subcommands. It is the surface of v1.
- **`Anon` chat service**, in v2: a resident bot service on WeChat, Lark (Feishu), and Telegram.
  - It is connected to chats or added to groups, and is triggered by events such as an @-mention.
  - Accounts connect through QR-code login or similar methods.
  - Incoming messages pass a two-level filter: a fast path and a slow path.
  - Results go back to the channel the request came from.
- Both surfaces reach the core through one channel input and output interface. v1 defines it, and the CLI is its first implementation.

## Consequences

- The core does not depend on any one surface.
- Chat messages are untrusted input, and anyone in a group can @-mention the bot.
- v1 ships the CLI only ([0008](0008-v1-core-skeleton-scope.md)).

## Open questions

- What the fast path and the slow path each handle, and how a message is sorted between them.
- Who may trigger what in group chats.
- Each platform's integration method (official bot or app APIs, or logging in an account by QR code) and its terms of use.
- How chats and groups map to anon sessions.
