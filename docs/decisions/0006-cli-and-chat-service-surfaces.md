# 0006. Two surfaces: the anon CLI and the Anon chat service

- Status: Accepted
- Date: 2026-12-11

## Context

The architecture sketch has chat platforms (WeChat, Lark, Telegram) as entry points, sends results back to WeChat and other source channels, and shows two forms on its right side: "Anon" and "CLI: anon".

## Decision

- **`anon` CLI**: the terminal surface, used interactively or through subcommands.
- **`Anon` chat service**: a resident bot service on WeChat, Lark (Feishu), and Telegram.
  - It is connected to chats or added to groups, and triggers automatically when @-mentioned.
  - Accounts connect through QR-code login or similar methods.
  - Results go back to the channel the request came from.
- Both surfaces use the same core.

## Consequences

- The core does not depend on any one surface.
- Chat messages are untrusted input, and anyone in a group can @-mention the bot.
- The chat service is scheduled for the stage after v1, so v1 ships the CLI only ([0008](0008-v1-core-skeleton-scope.md)).

## Open questions

- Who may trigger what in group chats.
- Each platform's integration method (official bot or app APIs, or logging in an account by QR code) and its terms of use.
- How chats and groups map to anon sessions.
