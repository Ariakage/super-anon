# V2 chat channels plan

Status: plan (2026-12-11), not implemented. Scope decisions are recorded
in the decision records; this document collects the implementation plan
for V2-01 (channel adapters) and V2-02 (fast/slow path) from
[0006](../decisions/0006-surfaces.md). Task rows live in
[docs/progress.md](../progress.md).

## Goal and non-goals

- Goal: the resident `Anon` bot service on Telegram and Lark (Feishu)
  in the first v2 release; WeChat is deferred (see the WeChat section
  and [0016](../decisions/0016-v2-scope-channels-and-memory-store.md)).
  A message addressed to the bot in a DM or group becomes work
  for the Router through the Session API; the answer goes back to the
  source channel ([0005](../decisions/0005-router-and-workers.md),
  [0006](../decisions/0006-surfaces.md)).
- Non-goals for the first channel release: media/files, voice, proactive
  marketing sends, and cross-platform identity linking. Text only.

## Shared framework (`src/channels/`)

Adapters are thin clients of the local service (0013). Because adapters
run inside the `anon serve` process, they talk to a small bridge the
composition root injects (implemented over the in-process
`SessionService`; the same interface works over the loopback
`SessionClient` for out-of-process deployments):

```ts
interface ChannelBridge {
  ensureSession(chatKey: string): Promise<string>; // session id
  send(sessionId: string, text: string, scope?: MemoryScope): Promise<void>;
  subscribe(sessionId: string, handler: (e: ProtocolEvent) => void): () => void;
}
```

Normalized inbound/outbound shapes per adapter:

```ts
interface InboundMessage {
  platform: "telegram" | "lark" | "wechat";
  chatId: string; topicId?: string;       // topic/thread when the platform has one
  senderId: string; senderName?: string;
  text: string; messageId: string; replyToId?: string;
  mentionedBot: boolean;
}
interface ChannelAdapter {
  platform: string;
  start(ctx: { bridge; config }): Promise<void>;
  stop(): Promise<void>;
  send(chat: { chatId: string; topicId?: string }, text: string, opts?: { replyToId?: string }): Promise<void>;
}
```

Framework pieces, implemented once in `src/channels/`:

- **Session mapping**: `platform:chatId[:topicId]` -> anon session id,
  persisted in the shared `anon.db` SQLite file (XDG data dir, see
  [v2-long-term-memory.md](v2-long-term-memory.md)) via a store module
  in the channels zone, so a chat keeps its conversation across restarts.
- **Dedupe**: processed platform message ids are recorded; replays
  (Telegram re-delivery, Lark WS reconnect) are dropped.
- **Reply path**: subscribe to the session, collect the final
  `assistant.completed` text (chat platforms do not stream tokens), and
  send it back chunked to each platform's limits. If a run ends without
  completion, send a short failure notice instead of silence.
- **Memory scope tagging**: sends through the bridge carry a memory
  scope (see [v2-long-term-memory.md](v2-long-term-memory.md)) so group
  memories stay in the group.
- **Lifecycle**: adapters start with `anon serve` when configured,
  reconnect with backoff, and stop with the service. The service's
  single-instance rule (0012) also guarantees Telegram's single-poller
  requirement.

## Fast path / slow path (V2-02)

The filter runs in the framework before anything reaches the Router:

- **Gate (both paths)**: in groups, only process messages that mention
  the bot (or reply to it); DMs always process. Senders/chats outside
  the configured allowlist are ignored. Chat input is untrusted: a
  group mention never grants more than anon's permission rules allow,
  and the prompt policy boundary (0014) still applies.
- **Fast path (no model call)**: deterministic commands handled by the
  adapter itself — `/help`, `/status` (active workers), `/cancel`,
  `/new` (fresh session for the chat), `/whoami` (resolved ids). These
  must answer identically with or without any model configured.
- **Slow path**: everything else is a normal Router run via the bridge.

## Per-platform selection

### Telegram — long polling (first implementation)

- `getUpdates` long polling (30 s server-side timeout) with a persisted
  offset; no public HTTPS endpoint or tunnel needed, which fits a
  loopback resident service. Webhook is explicitly not used.
- Bot token from config file (0600, beside `endpoints.json` conventions).
- Send with `sendMessage`, `reply_to_message_id` when replying; plain
  text first (Markdown parse errors avoided), split at 4096 chars.

### Lark (Feishu) — WebSocket long connection

- Self-built app with bot capability; subscribe `im.message.receive_v1`
  over the long-connection (WebSocket) mode — no public callback URL
  required. App ID/Secret from config; region (`feishu` vs `lark`)
  configurable.
- Replies via the reply-message API, linked to the original message.
- Implementation uses the official Lark SDK for the WS framing; that
  dependency is scoped to `src/channels/` and decided when V2-01 lands.

### WeChat — deferred after the first v2 release

Decision ([0016](../decisions/0016-v2-scope-channels-and-memory-store.md)):
the first v2 release ships Telegram + Lark only. Research (2026-12-11)
found three routes, with very different risk, to revisit later:

1. **Official iLink / ClawBot plugin** (released March 2026): personal
   accounts authorize a bot via WeChat Settings → Plugins → WeChat
   ClawBot; messages flow over a server-side HTTP/JSON API
   (`ilinkai.weixin.qq.com`). The only personal-account route without
   ban risk, but it needs a verification spike (docs/terms, group
   support, rate limits) and may be DM-only in practice.
2. **WeCom (Enterprise WeChat) self-built app**: official, but reaches
   only enterprise members — a different audience than personal chats.
3. **Unofficial iPad/hook protocols**: explicitly prohibited by
   WeChat's terms and actively enforced (warnings and bans, automated
   replies named). Excluded; only ever on a disposable account with
   explicitly accepted risk, which is not the plan.

## Configuration

One user-only file, `~/.config/anon/channels.json` (XDG first, same
resolution as other anon config), holding per-platform credentials and
allowlists, e.g. Telegram `botToken` + allowlist, Lark
`appId`/`appSecret`/`region`, WeChat iLink credentials once the spike
settles their shape. Secrets are never logged (same rule as endpoints).

## Sequencing and tests

1. Framework + Telegram (mapping store, dedupe, bridge, fast path).
2. Lark over WebSocket.
3. WeChat: deferred — revisit with an iLink verification spike when a
   later release schedules it.

Tests: normalized-event handling and reply chunking with fake platform
clients injected per adapter (fake `fetch` for Telegram's HTTP API),
dedupe/offset persistence against temp stores, gate/fast-path tables.
No live platform calls in the default suite (same rule as ACP acceptance).

## Open decisions

- Allowlist defaults: deny-by-default per platform, with the owner
  opting chats/users in — confirm this is the desired default.
- Whether `/new` also clears the chat's memory scope or only its session.
- WeChat form factor when it is scheduled (iLink DM vs WeCom groups),
  after a verification spike.
