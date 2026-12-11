# 0016. V2 scope: Telegram + Lark first; memory in an XDG-data SQLite store

- Status: Accepted
- Date: 2026-12-11

## Context

V2 adds the `Anon` chat service ([0006](0006-surfaces.md)) and shared
long-term memory ([0007](0007-shared-long-term-memory.md)). Planning
research on 2026-12-11 found: Telegram long polling and Lark WebSocket
long connections both work from a loopback resident service with no
public endpoint; for WeChat, unofficial iPad/hook protocols violate the
terms and are actively enforced with bans, the official iLink/ClawBot
personal-account API (March 2026) is promising but sparsely documented
and may be DM-only, and WeCom reaches only enterprise members. Full
analysis is in [v2-chat-channels.md](../design/v2-chat-channels.md) and
[v2-long-term-memory.md](../design/v2-long-term-memory.md).

## Decision

- **First v2 release ships Telegram + Lark only.** WeChat is deferred
  until an iLink verification spike settles its terms, group support,
  and limits. Unofficial WeChat protocols remain excluded. Telegram
  uses long polling; Lark uses the WebSocket long connection
  (`im.message.receive_v1`).
- **Long-term memory lives in one SQLite database** (`bun:sqlite`, FTS5
  recall) at the XDG data path — `$XDG_DATA_HOME/anon/anon.db`, else
  `~/.local/share/anon/anon.db` — with config files staying in
  `~/.config/anon/`. The channel session-mapping table lives in the
  same file, written by the channels store module.

## Consequences

- V2-01 starts with the shared adapter framework + Telegram, then Lark;
  no public webhook endpoint is ever required of the loopback service.
- The memory store and the channel mapping share one file and one
  writer (the resident service), so scope threading ([0007](0007-shared-long-term-memory.md))
  and mapping persistence stay consistent.
- WeChat can be added later behind the same adapter interface without
  redesigning the framework; its form factor (iLink DM vs WeCom groups)
  is decided by the spike, not now.
