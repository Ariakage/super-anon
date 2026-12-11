# WeChat iLink / ClawBot verification spike

Status: research report (2026-12-11). Research only; no code or config was
changed for this spike. It answers the verification questions left open by
[0016](../decisions/0016-v2-scope-channels-and-memory-store.md) and
[v2-chat-channels.md](v2-chat-channels.md): terms, group support, and limits
for the official iLink route.

Decision (2026-12-11): WeChat stays deferred. The conditional-go probe
described in §7 was not run; revisit when a live-account test is
scheduled or Tencent stabilizes the server contract. Telegram + Lark
remain the shipped v2 channels.

Evidence labels used throughout:

- **Verified** — primary source: Tencent's own plugin repository
  (`Tencent/openclaw-weixin`, including its client-derived protocol document
  and code), Tencent/WeChat developer documentation, or the ClawBot terms
  text itself.
- **Reported** — secondary source: contemporaneous press quoting Tencent,
  vendor documentation from other agent frameworks, maintained or
  issue-tracker evidence from third-party implementers. Reported claims are
  not independently re-verified with a live account.
- **Unknown** — no reliable public evidence found; only a live-account test
  can settle it.

One framing caveat up front (**Verified**): Tencent's protocol document
states that it is based on the current client code, and that "client types
and behavior do not establish the complete server contract." There is no
stable, public, server-side API contract for iLink comparable to the
Telegram Bot API documentation. Everything below that describes the wire
protocol is therefore "what Tencent's official client sends and accepts,"
which is the best available evidence short of a live test.

## 1. What iLink / ClawBot is

- **Official names.** The in-WeChat feature is the **WeChat ClawBot plugin**
  （微信ClawBot插件）, nicknamed the "lobster plugin" （龙虾插件）. The
  underlying bot protocol is **iLink** （智联）. Tencent's reference client
  is the npm package `@tencent-weixin/openclaw-weixin` in the
  `Tencent/openclaw-weixin` GitHub repository (**Verified**).
- **Operator.** Tencent — specifically Shenzhen Tencent Computer System
  Co., Ltd., the signatory of the ClawBot terms (**Verified**, terms text).
  The maintainer of the reference plugin is Tencent's Weixin team
  (**Verified**, repository README).
- **Launch.** 22 March 2026, announced by Tencent with a gradual rollout
  ("逐步放量"), initially requiring WeChat iOS 8.0.70+ / Android 8.0.69+;
  HarmonyOS was not supported at launch (**Reported**: contemporaneous
  IT之家/TechWeb coverage of Tencent's announcement). The terms classify
  ClawBot as a tool operated by Tencent "through relevant pages in the
  WeChat software" that lets a user interact with an AI service "deployed
  or used by the user themselves" (**Verified**, terms §1.2). At launch the
  announced use case was connecting OpenClaw, but the terms are written
  generically for "third-party AI services," not OpenClaw-only
  (**Verified**, terms §1.1–1.2, §3.1).
- **Positioning.** Tencent acts as a pipe: it provides only message
  send/receive between the plugin and the third-party AI service, does not
  store inputs/outputs on its servers, and provides no AI service itself
  (terms §3.2, §5.2). It does collect IP addresses, operation logs, and
  device/software information for security audit (terms §5.3)
  (**Verified**).

### Authorization flow

1. The user enables the plugin in the WeChat app:
   **Me → Settings → Plugins → WeChat ClawBot**, then enables/authorizes it
   following the page prompts. Tapping "Connect" on first use constitutes
   acceptance of the ClawBot terms (**Reported** for the in-app path
   — press screenshots/accounts of the plugin page; **Verified** for
   "clicking Connect = acceptance," terms §3.3). The plugin page also
   displayed a terminal install command for the OpenClaw-side plugin
   (**Reported**, launch coverage).
2. The agent-side program (OpenClaw, or any compatible client) requests a
   bind QR code from the iLink backend, displays it, and the user scans it
   with WeChat and confirms the authorization (**Verified**, Tencent
   protocol document, QR login section; corroborated by the WeChat
   developer documentation for the knowledge-assistant product, which
   exposes the same flow as `/api/v1/wechat/qrcode` +
   `/api/v1/wechat/qrcode/status` returning
   `bot_token`, `ilink_bot_id`, `ilink_user_id`, `baseurl`).
3. After binding, a distinct **"WeChat ClawBot" conversation** appears in
   the scanning account's chat list. Messages sent to that conversation
   reach the agent; ordinary DMs to the personal account itself never
   reach the channel (**Reported**: Qwen Code vendor documentation;
   consistent with the Tencent plugin, which only consumes `getUpdates`
   for the bot identity).

Two binding variants exist in Tencent's current client (**Verified**,
protocol document):

- **Self-bind** (default): the operator scans the bind QR with their own
  WeChat account; no extra step.
- **Other-owner bind**: the client first obtains a `bot_spam_ticket` via a
  real-name authorization CGI (`weixin110.qq.com/security/acct/
  botrealnameverifycgi`, steps `get_auth_url` / `query_auth_result`). The
  account scanning the real-name QR must already have WeChat Pay real-name
  verification enabled. Only then is a bind QR requested, carrying the
  ticket.

Additionally, the server may require a phone PIN during binding: QR status
polling returns a `need_verifycode` state, the digits shown on the phone
are entered client-side, and sent as `verify_code` on the next poll
(**Verified**, protocol document).

### Credential / token lifecycle

- On `confirmed`, the client stores four values: **`bot_token`** (Bearer
  credential), **`ilink_bot_id`** (the bot account, form
  `…@im.bot`), **`ilink_user_id`** (the scanning user's id, form
  `…@im.wechat`), and **`baseurl`** (API host; may differ from the default
  gateway, e.g. after an IDC redirect during QR polling) (**Verified**).
- **Expiry of `bot_token`: Unknown.** No expiry field exists in the login
  response types, and Tencent publishes no lifetime. The observable failure
  mode is application error **`errcode`/`ret` = -14** ("stale token"): the
  reference client pauses *all* API calls for that account for **1 hour**
  and then resumes polling (**Verified**, `session-guard.ts`,
  `monitor.ts`). Whether the same token becomes usable again after the
  pause, is silently rotated, or must be replaced by re-login is not
  documented. One vendor integration (Qwen Code) instructs users to stop
  the channel and re-login on -14 (**Reported**), and at least one
  silent-drop report describes re-scanning after a -14 expiry, receiving a
  new `bot_id` (**Reported**, Tencent issue tracker #399). Treat "token
  eventually requires re-scan" as likely; measure it live (see §7).
- `local_token_list`: when requesting a bind QR, the reference client sends
  up to its 10 most recent local bot tokens so the server can recognize an
  already-bound bot and answer `binded_redirect` instead of issuing a
  duplicate session (**Verified**, protocol document; changelog 2026-04-28).
  This implies the server tracks bindings per (user, client instance) and
  that re-binding the same client is idempotent-ish, while a fresh client
  identity gets a fresh `bot_id` (**Reported**, issue #399 timelines show
  new `bot_id` per rebind after expiry).
- Credentials are stored locally by the agent program; the reference
  plugin persists account state with `0600` permissions (its sync/journal
  state file) (**Verified** for the plugin; anon should do the same).

## 2. Protocol

Transport (**Verified**): plain **HTTPS + JSON** (HTTP/1.1 fetch semantics;
no WebSocket, no binary framing), default base
`https://ilinkai.weixin.qq.com`, media CDN base
`https://novac2c.cdn.weixin.qq.com/c2c`. All paths are under
`/ilink/bot/…`. `baseurl` returned at login replaces the default host for
subsequent calls.

### Endpoints (as implemented by Tencent's client)

| Operation | Method / path | Purpose |
|---|---|---|
| QR code | `POST /ilink/bot/get_bot_qrcode?bot_type=3` | Bind QR code (`bot_type=3` is hardcoded; meaning undocumented) |
| QR status | `GET /ilink/bot/get_qrcode_status?qrcode=…` | Long-poll bind state (35 s client wait); states include `wait`, `scaned`, `confirmed`, `expired`, `need_verifycode`, `verify_code_blocked`, `scaned_but_redirect` (→ switch poll host to `redirect_host`), `binded_redirect` |
| Receive | `POST /ilink/bot/getupdates` | Long-poll inbound messages (server holds ≈35 s; server may suggest next timeout via `longpolling_timeout_ms`) |
| Send | `POST /ilink/bot/sendmessage` | Send one message (one `MessageItem` per request in Tencent's builders) |
| Upload URL | `POST /ilink/bot/getuploadurl` | CDN media upload parameters |
| Config | `POST /ilink/bot/getconfig` | Returns a `typing_ticket` |
| Typing | `POST /ilink/bot/sendtyping` | Set/cancel typing indicator (`status` 1/2) |
| Lifecycle | `POST /ilink/bot/msg/notifystart` / `…/notifystop` | Tell backend the client started/stopped |

There is **no** endpoint for: editing/recalling messages, fetching history,
listing chats/contacts/groups, or webhook registration (**Verified** by
absence from Tencent's endpoint table; history absence is also stated in
third-party protocol analyses, **Reported**).

### Authentication and common metadata (**Verified**)

Authenticated POSTs carry `AuthorizationType: ilink_bot_token`,
`Authorization: Bearer <bot_token>`, `Content-Type: application/json`,
`X-WECHAT-UIN` (base64 of the decimal string of a fresh random uint32 per
request; purpose not stated by Tencent), `iLink-App-Id: bot`, and
`iLink-App-ClientVersion` (plugin version encoded `0x00MMNNPP` as a decimal
string). Bodies include `base_info: { channel_version, bot_agent }`.
`bot_agent` is a UA-style observability string (default `OpenClaw`, max
256 bytes after sanitization) — explicitly **not** authentication or
routing.

`channel_version` matters: the backend parses the first three integers
(`major.minor.patch`) as *the plugin generation version*. Tencent's
protocol guidance for other hosts is to put the openclaw-weixin generation
version first and their own version as a suffix, e.g.
`3.0.1/hermes-1.2.0`. Unparseable or below-minimum versions are treated as
`0.0.0`/unsupported by server-side bookkeeping (**Verified** as client-doc
statement of server behavior; whether a non-conforming `channel_version`
is *rejected* at runtime is **Unknown** — see §7, U1).

### Message formats (**Verified** from Tencent types/protocol doc)

Inbound (`WeixinMessage`): `message_id` (uint64, string on the wire),
`from_user_id`, `to_user_id`, `client_id`, `seq`, `create_time_ms`,
`session_id`, `group_id`, `message_type` (1=user, 2=bot),
`message_state` (0=new, 1=generating, 2=finished),
`context_token`, `run_id`, and `item_list[]`.

`MessageItem.type`: 1=text (`text_item.text`), 2=image, 3=voice
(`voice_item` may carry a server speech-to-text transcript in `.text`),
4=file (`file_name`, `len` as decimal string), 5=video, 11=tool-call-start,
12=tool-call-result. Items may carry `ref_msg` (quoted message: inline
`message_item` and/or server id `svr_id`, plus optional `partial_text`).

Outbound text send (the shape an adapter needs):

```json
{
  "msg": {
    "from_user_id": "",
    "to_user_id": "<target @im.wechat id>",
    "client_id": "<fresh client-generated id>",
    "message_type": 2,
    "message_state": 2,
    "context_token": "<echoed from inbound>",
    "item_list": [{ "type": 1, "text_item": { "text": "…" } }]
  },
  "base_info": { "channel_version": "…", "bot_agent": "…" }
}
```

Successful response is `{ "ret": 0, "message_id": "…" }` in Tencent's types
— but see the silent-drop caveat in §4: in current production incidents the
response is sometimes exactly `{"ret":0}` with **no** `message_id`
(**Reported**, multiple Tencent-tracker issues).

### `context_token` — the central concept

Every inbound message carries a `context_token` for its conversation.
Tencent's client stores the latest token per (account, user), persists it
to disk (`0600`-style local state), and echoes it verbatim on every
outbound send; a code comment states the server rejects sends with
`ret=-2 prepare failed` when a valid token is missing (**Verified** as
client behavior + in-code server-behavior claim). Counter-evidence exists:
a controlled Hermes-agent experiment (Sep 2026) found that *clearing* the
token (tokenless send) succeeded when a stale token failed
(**Reported**, hermes-agent #112709) — so tokenless text sends are at least
sometimes accepted as a degraded fallback. Whether tokenless is accepted
for media, or in all server versions, is **Unknown**. Adapter design must
therefore: always echo the latest token when available, and treat
tokenless retry on `ret=-2` as a best-effort fallback, not a guarantee.

Token validity window: **Reported** at ≈24 hours by several independent
implementers (OpeniLink documentation; PushPlus/MagicPush channel docs
cited in a bridge ADR). One bridge's local measurements (Nov 2026) show
successful proactive sends at token ages of 14.4 h and 18.0 h, plus an
anomalous `ret=-2` at 14.6 h followed by success at 18.0 h the same day —
i.e. **not** a pure TTL boundary (**Reported**, dsh-im-wechat ADR-0015).
A single blog chain claims a ~90-second token life (via a Tencent Cloud
community article); that contradicts the 18-hour measured success and is
not relied on here. Official lifetime: **Unknown** (Tencent publishes no
number; the terms only reserve the right to decide "message send/receive
scale or frequency," §4.7).

A second reported quota dimension: some channel vendors state roughly
"10 outbound messages, then the user must speak again" per window
(**Reported**, PushPlus/MagicPush/OpeniLink via ADR-0015). Unverified
against Tencent (**Unknown** officially).

### Media support (**Verified** in Tencent's client)

Text, image, voice, file, and video are all supported in both directions.
Media bytes live on Tencent's CDN, AES-128-ECB encrypted (PKCS#7 padding,
per-file 16-byte key). Upload: `getuploadurl` → encrypt → POST ciphertext
to the returned URL → read `x-encrypted-param` response header → reference
via CDN media object (`encrypt_query_param`, base64 `aes_key`,
`encrypt_type`, optional `full_url`). Download mirrors this. Key encoding
has two accepted forms on decode (raw 16 bytes base64, or hex-string
base64); Tencent's current senders emit the hex-string-as-base64 form
(**Verified**, protocol document — note one third-party SDK documents the
opposite-by-type split, an example of ecosystem drift; see §6).
Inbound voice may include a transcript; without one, Silk audio must be
downloaded/transcoded client-side (Tencent ships a Silk transcoder).
Server-side maximum media sizes: **Unknown** (the reference plugin's
25 MiB per-file quote-cache cap is a local client policy, not a server
limit).

### Message size limits

Official limit: **Unknown** — Tencent publishes no number. Evidence:
one bridge's experiments delivered a 5,000-character message and had a
7,337-character message rejected with `ret=-2` (**Reported**, ADR-0015);
multiple independent implementers conservatively chunk at 1,800–2,000
characters (whitespace-aware) (**Reported**: dsh bridges, wechat-pet).
Tencent's own plugin applies a streaming Markdown filter to outbound text
but the chunking limit (if any) sits in host deliver logic not reviewed
here. For anon, chunk at ≤2,000 characters per `sendmessage` (see §6).

### Typing / streaming

- **Typing**: fully supported via `getconfig` (per-user `typing_ticket`)
  + `sendtyping` (**Verified**). Vendor docs confirm the "…" indicator is
  shown natively (**Reported**, Qwen Code docs).
- **Streaming text**: there is no edit-message operation; "streaming" can
  only mean sending successive messages. The protocol has
  `message_state=1` (generating) and tool-progress item types 11/12, and
  Tencent's plugin sends tool-call progress messages (with a circuit
  breaker after 3 consecutive failures) (**Verified**). For anon's
  final-answer reply model this is unnecessary; typing + one final chunked
  send suffices. Whether clients render `message_state=1` text
  incrementally in place is **Unknown** and not needed.

## 3. Conversation model

**DM-only, owner-only, one-to-one. Groups are officially prohibited.**
This is the single most important finding for anon's planning:

- At launch Tencent stated (quoted verbatim in contemporaneous press):
  "微信ClawBot是你与自己拥有的 OpenClaw 之间的私密消息通道，其他用户
  无法添加你的微信ClawBot。此外，目前，微信ClawBot不能被加入微信群，
  仅支持个人单点使用" — a private channel between you and your own
  OpenClaw; other users cannot add your ClawBot; it cannot be added to
  WeChat groups; personal single-point use only (**Reported**, TechWeb via
  multiple outlets reproducing Tencent's statement, 2026-03-22/23).
  A parallel launch statement says it "only supports one-to-one private
  chat mode, is prohibited from being pulled into groups, and other users
  cannot add or view it" (**Reported**).
- Vendor documentation from independent frameworks repeats this:
  Qwen Code — "WeChat iLink Bot only supports private chat — no groups";
  and importantly, models the identity correctly: scanning *authorizes a
  bot for your account*; a separate "WeChat ClawBot" conversation appears
  in *your* chat list; DMs to your personal account never reach the bot;
  other people cannot reach the bot by messaging your account
  (**Reported**, Qwen Code docs, updated 2026-11-13).
- Tencent's current plugin **hard-codes** the DM model: inbound context is
  built with `ChatType: "direct"`, `From` = `To` = `from_user_id`, and
  (since v3.0.0-beta-0, 2026-11-09) admission is decided by comparing
  `from_user_id` against the `userId` saved at QR login — i.e. only the
  account owner's own messages are admitted; the host's pairing/allowlist
  machinery is deliberately not consulted (**Verified**, plugin code +
  changelog).
- A dated third-party investigation (2026-09-13) tried four UI paths to
  add the bot to a group and found no entry point at all (cc-connect
  issue #1841) (**Reported**).

Nuances and non-contradictions:

- The wire type contains a `group_id` field. Tencent's protocol document
  explicitly warns that type-surface fields "do not establish the complete
  server contract" and do not imply feature support (**Verified**). Treat
  `group_id` as vestigial/unused for this product; third-party claims that
  "the protocol natively supports groups" (e.g. one Python SDK's doc) are
  inference from that field and conflict with Tencent's product statement.
- **Topics/threads**: none. There is one DM conversation per bound
  account. Quote/reply (`ref_msg`) exists inside DMs (§2).
- **@-mention semantics**: not applicable — no groups, and in the DM the
  user is always addressing their own bot. `mentionedBot` is therefore
  effectively always true.
- **Sender identity**: `from_user_id` (`…@im.wechat`) and the bound
  `ilink_user_id` are the only identity signals. There is **no nickname,
  avatar, or profile field** anywhere in Tencent's message types
  (**Verified**). Since the only admitted sender is the owner, this costs
  nothing in v1; `senderName` simply stays unset (or is configured locally
  as the owner label). Group member info: not applicable.

Mapping to anon's normalized inbound (see also §6):

| Field | iLink value |
|---|---|
| `platform` | `"wechat"` |
| `chatId` | `from_user_id` (the owner's `@im.wechat` id — the DM peer) |
| `topicId` | — (none) |
| `senderId` | `from_user_id` |
| `senderName` | unavailable; omit |
| `text` | `text_item.text`, or voice transcript, or media placeholder |
| `messageId` | `message_id` (fallback: item `msg_id`) |
| `replyToId` | `ref_msg.svr_id` or referenced item's `msg_id`, when quoted |
| `mentionedBot` | `true` (DM always addressed) |
| `isGroup` | `false` (adapter must never produce group chats) |

## 4. Reliability

Mechanics (**Verified**, Tencent monitor implementation):

- **Long-poll loop**: `getupdates` with the previous response's
  `get_updates_buf` cursor (empty string first/reset). Server holds the
  request up to its timeout (≈35 s, `longpolling_timeout_ms` may override
  the next wait). Cursor must be persisted; not returning it replays
  messages. Tencent v3 persists cursor + pending inbound messages
  atomically in one `0600` state file and replays pending messages in
  receive order after restart; messages interrupted *during* execution are
  kept as "interrupted" and **not** auto-retried (to avoid duplicate tool
  calls).
- **Backoff**: poll/API failures sleep 2 s; after 3 consecutive failures,
  30 s. Timeouts/cancellation of the in-flight poll are handled cleanly
  (empty result / exit), and stop cancels the poll immediately via
  `AbortSignal`. `notifyStop` is sent on shutdown (best-effort).
- **-14 stale token**: pause everything for that account 1 hour, then
  resume (**Verified** client policy; server semantics **Unknown**, §1).
- **Dedupe**: Tencent dedupes on (account, sender, message ID), retaining
  the last 10,000 completed IDs; inputs without message IDs cannot be
  reliably deduped. It explicitly does **not** guarantee exactly-once
  execution (**Verified**). Duplicate delivery of the same inbound message
  is reported by other implementers too (**Reported**, dsh bridge README:
  "the same message may be delivered twice by WeChat; dedupe by
  `message_id`").
- **Ordering**: messages arrive in an array per poll with `seq` available;
  Tencent processes sequentially per sender (with optional opt-in
  batching). For anon's single-owner DM, sequential processing is trivial.
  Cross-restart ordering guarantee is the client's journal cursor (§above).
- **Send path**: non-zero `ret` throws in Tencent's client. `client_id`
  must be fresh per send (each chunk separate). No server-side idempotency
  key semantics are documented; `client_id` is the only candidate
  (**Unknown** whether the server dedupes on it).
- **Single poller per account**: concurrent pollers on one account are a
  known footgun (cursor/session contention); incident reporters explicitly
  ruled out multi-instance polling as a confounder (**Reported**, Tencent
  issues). anon's single-instance resident service naturally enforces one
  poller — keep it that way; never run a second probe against the same
  bound account concurrently with a live adapter.

Error-code reality (**Reported**, multiple independent implementers +
Tencent tracker):

- `ret=-2 / errmsg="prepare failed"` is **ambiguous**: stale
  `context_token`, genuine rate limiting, and over-long single messages all
  surface as -2 (Hermes-agent #112709/#82502/#35949; ADR-0015's
  measurements). Hermes's controlled experiment: idle peer →
  `prepare failed`; peer sends any DM → immediate send succeeds; clearing
  the token → tokenless send succeeds (**Reported**).
- **`ret=0` without `message_id` = suspected silent drop.** Since roughly
  August 2026 and intensifying Nov–Dec 2026, multiple account holders
  report: inbound (`getupdates`) and `getconfig` healthy, but
  `sendmessage` returns HTTP 200 `{"ret":0}` with no `message_id` and the
  message never appears in WeChat — account-level (follows the WeChat
  account across rebinds/new bot ids), sometimes recovering spontaneously
  hours later. Tencent-tracker issues #280, #310, #371, #379, #387, #398,
  #399 (the latter with detailed same-day timelines, Nov–Dec 2026,
  unassigned at last fetch) (**Reported** — user reports on Tencent's own
  tracker, not a Tencent postmortem; prevalence/frequency **Unknown**).
  Practical consequence: an adapter should treat a `sendmessage` response
  with `ret=0` but **no `message_id`** as a failed/suspect delivery
  (log loudly, surface in status), not as success. Tencent's own client
  does not currently do this check for text sends (**Verified** from
  `send.ts`: it accepts the response and optionally caches the id).

Rate limits: no official numbers (**Unknown**). Terms §4.7 reserve
Tencent's right to decide "information send/receive scale or frequency"
and to identify/intercept/block (**Verified**). The ~10-per-window claim
is **Reported** only (§2). Design assumption: low-frequency personal chat
is the intended envelope; burst/proactive mass sends are out of envelope.

Reconnect/resume for a localhost-resident long-lived client is therefore
well-understood in shape (persist cursor + context tokens + credentials,
backoff, -14 pause, single poller, dedupe by message_id) but has three
server-side unknowns that only soak time reveals: token lifetime,
context-token window behavior, and silent-drop incidence (§7).

## 5. Terms & risk

Source: 《微信ClawBot功能使用条款》 (WeChat ClawBot Feature Terms), the
special terms under the Tencent WeChat Software License and Service
Agreement and the WeChat Personal Account Usage Norms. Full text mirrored
in a third-party repository (hao-ji-xing/cc-weixin `protocol.md`); no
official public URL for the standalone terms text was located during this
spike, so clause citations are **Verified text, mirror-hosted**.

Key provisions:

- **What it is** (§1.2, §3.1): a Tencent-operated tool connecting the user
  to *their own deployed/used third-party AI service*. Third party = AI
  software/tech service providers outside WeChat (§1.1). Nothing in the
  terms limits this to OpenClaw; equally, nothing guarantees any specific
  client/agent is accepted — Tencent decides (§4.7 below).
- **Pipe model** (§3.2, §5.2): Tencent only relays messages; does not
  store your inputs/outputs on servers; provides no AI. You bear
  responsibility for instructions and outcomes (§3.2, §4.4–4.5), including
  caution for file-modifying/deleting/devices/system-setting actions
  (§4.9).
- **Your obligations** (§4.2–4.6): use your own account independently;
  bear third-party fees yourself; ensure your AI software/service is
  lawful; comply with the Personal Account Usage Norms; no illegal or
  harmful content; **no bypassing/cracking WeChat technical protections**;
  no violating laws or harming network/data/product security.
- **Tencent's reserved control** (§4.7): Tencent may decide supported
  client types, eligibility conditions and scope, which third-party AI
  services may connect, and message scale/frequency; may identify inputs,
  outputs and technical connections and take risk warnings, interception,
  or blocking measures.
- **As-is** (§4.8): no warranty of applicability, accuracy, completeness,
  or uninterrupted/error-free operation.
- **Privacy** (§5): Tencent collects and transmits your input/output
  content to your configured AI service (§5.1 — note the tension with the
  "does not store" pipe statement: relayed/collected in transit, not
  persisted server-side per §5.2); collects IP, operation logs, device and
  software info (§5.3); third parties handle personal data independently
  (§5.5). If messages contain others' personal information, authorization
  constraints apply (§5.1) — moot for owner-only DMs, relevant if quotes
  of others' content are forwarded by the owner.
- **Breach handling** (§6.1, §6.4): for violations of the terms/license/
  norms, Tencent may warn, suspend, or terminate service per the Personal
  Account Usage Norms; if your connected AI software/service violates law
  or endangers WeChat product security, Tencent may restrict/suspend/
  terminate the *connection*.
- **Unilateral change/termination** (§7.2): Tencent may change, interrupt,
  suspend, or terminate the feature per business needs, announced via
  notice, without liability. Terms may be revised unilaterally (§7.3).
- **Age gate** (preamble): under-18s need guardian accompaniment/consent.
- **Fees**: the terms are silent on price ("bear third-party fees
  yourself" refers to the AI service, §4.3). Launch press stated the
  plugin itself charges nothing (**Reported**). Commercial use: **no
  explicit prohibition or permission found in the terms**; the product
  framing is personal, single-point use (§3 findings). For anon — a
  personal, self-hosted, single-owner agent reached by its owner — the
  natural reading is within scope.

**Ban risk under normal use:** iLink is the sanctioned, official channel;
using it as designed is the proposal's entire premise and is not the
terms-violating automation that the Personal Account Usage Norms target
(unofficial iPad/hook protocols remain excluded, unchanged). Residual
risks are *service* risks, not account-ban risks: throttling/interception
(§4.7), connection termination for a disallowed AI service (§6.4), and
feature termination (§7.2). One product-level caution: binding appears to
be per-account-per-client-instance (new `bot_id` per fresh bind;
`binded_redirect` for recognized ones) — whether one WeChat account can
simultaneously serve two different agent programs (e.g. OpenClaw *and*
anon) is **Unknown**; assume possibly exclusive until tested (§7, U8).

Account requirements: a personal WeChat account (already a WeChat user
under the license agreement + privacy guide, §4.2), current app version
with the plugin visible (§1), and — only for the other-owner bind path —
WeChat Pay real-name verification on the authorizing account
(**Verified**). No enterprise/WeCom account is involved.

## 6. Ecosystem and implementation size

### Maintained implementations

| Project | Language | License | Maturity signal (accessed 2026-12-11) |
|---|---|---|---|
| `Tencent/openclaw-weixin` (`@tencent-weixin/openclaw-weixin`) | TypeScript | MIT | **Reference implementation.** ~1.1k stars / 187 forks, 122 commits, v3.0.0-beta-1 (2026-11-20) and active fixes through Nov–Dec 2026. Hard-coupled to the OpenClaw host runtime (Node ≥22.13, OpenClaw ≥2026.3.22 runtime check, peer ≥2026.5.12) — cannot be embedded in anon's Bun runtime as-is; best used as the protocol reference/port source (**Verified** repo facts). |
| `photon-hq/wechat-ilink-client` | TypeScript | Apache-2.0 | Standalone, zero-runtime-dependency client (83 stars, created 2026-03-22, pushed 2026-11-12). Attractive shape for anon, **but drifted** from Tencent's current protocol: documents `GET get_bot_qrcode` (Tencent now `POST`), defaults `channel_version` to `"standalone-0.1.0"` (unparseable under Tencent's version rules), sets `Content-Length` manually (a pattern Tencent removed for Node 24/undici breakage), omits `iLink-App-Id` on QR polling, and documents a per-type AES-key split that Tencent's current doc contradicts. Use as cross-check only, not as a drop-in dependency without audit + fixes (**Verified** by reading its current source/README). |
| `nightsailer/wechat-clawbot` | Python | MIT | 15 stars; last push 2026-03-31 — stale. Its protocol write-up is useful background but contains outdated/over-claimed points (e.g. inferring group support from `group_id`). Reference only (**Verified** repo metadata). |
| `daemon365/weixin-clawbot` | Go | MIT | 4 stars; last push 2026-03-24 — effectively abandoned for practical purposes (**Verified** repo metadata). |
| Framework integrations (not SDKs): AstrBot (Python, AGPL-3.0, ~48k stars, actively pushed Dec 2026), cc-connect (Go bridge, ~16.6k stars, active; **no license file** — reference only), Qwen Code channels, Hermes-agent gateway, OpeniLink Hub, various DeepSeek-Harness bridges | — | varies | Their existence and continued operation is evidence that multiple non-OpenClaw agent hosts run over iLink in production today (**Reported**). None is a suitable code dependency for anon (wrong language/runtime, copyleft/no-license, or whole-product scope). |

### Recommendation on approach: hand-roll, following Tencent's document

The text-only surface an anon needs is small and fully specified by
Tencent's protocol document + types (`api.ts`, `types.ts`, `monitor.ts`,
`send.ts`, `inbound.ts`). Hand-rolling in Bun/TypeScript with `fetch`
avoids: an Apache-2.0 dependency whose wire behavior has drifted, Bun/Node
edge cases Tencent already hit (manual `Content-Length`), and unvalidated
`any`-typed payloads (against anon's conventions: validate external input
explicitly, no unchecked assertions). photon's client remains a useful
second opinion during implementation; nightsailer's doc is useful history
with the caveats above.

### Adapter shape and estimated size

Behind anon's `ChannelAdapter` (normalized inbound + send-by-reply), a
text-only v1 iLink adapter decomposes as:

1. **QR login** (self-bind path): `get_bot_qrcode` → display QR →
   `get_qrcode_status` long-poll with redirect/PIN/refresh handling →
   persist `{bot_token, ilink_bot_id, ilink_user_id, baseurl}` `0600`.
   (Other-owner real-name bind can be deferred to a later increment.)
   ≈150–250 lines.
2. **API client**: headers (incl. random `X-WECHAT-UIN`, `iLink-App-Id:
   bot`, client-version encoding), `base_info`
   (`channel_version` in Tencent's `3.x.x/<host>` form until the live test
   settles acceptance — §7 U1; `bot_agent: "Anon/<version>"`), timeouts +
   `AbortSignal`, `ret`/`errcode` validation. ≈120 lines.
3. **Poll loop**: cursor load/save (`0600`, atomic write), 35 s long-poll,
   Tencent-style backoff (2 s, 30 s after 3 failures), -14 → 1 h pause,
   `notifyStart`/`notifyStop`, sequential delivery to the bridge, dedupe
   via the framework's message-id store. ≈180 lines.
4. **Inbound normalization**: first text item → text; voice transcript →
   text; media items → placeholder text in v1 (download later); `ref_msg`
   → `replyToId`; `senderId`/`chatId` = `from_user_id`; admit only
   `from_user_id === ilink_user_id` (owner), drop anything else (defense
   in depth; expect none). ≈80 lines.
5. **Send-by-reply**: per-chat latest `context_token` store (persisted);
   fresh `client_id` per chunk; chunk text at ≤2,000 chars on whitespace
   boundaries; one item per request; treat `ret≠0` as error and
   `ret=0`-without-`message_id` as suspect-silent-drop (log + status);
   on `ret=-2`, one tokenless retry for text, then surface failure.
   Proactive sends (no recent inbound): attempt with cached token, else
   queue/defer — never silently drop. ≈150 lines.
6. **Typing** (optional v1): `getconfig` ticket cache + `sendtyping`
   start/cancel around runs. ≈60 lines.
7. **Tests**: fake-`fetch` doubles for QR flow, poll loop, normalization,
   chunking, -14 pause, -2 handling, silent-drop detection. Adapter code
   ≈700–900 lines total; tests comparable in spirit to the Telegram fake-
   fetch tests planned in v2-chat-channels.md.

Media (CDN upload/download + AES-128-ECB) adds ≈300–400 lines and should
be a separate increment after text-only ships; anon's first channel
release is text-only anyway (v2-chat-channels.md non-goals).

## 7. Recommendation

**Go — DM-first, conditional on a small live-account probe.** Groups are
officially prohibited and technically unreachable, so "go (groups too)" is
not a real option; the decision is between owner-DM now vs defer-again.
The DM surface is real, official, documented at the client level by
Tencent, already operated by several independent agent frameworks, and it
fits anon's single-owner personal-agent shape (the WeChat channel is the
owner talking to their own resident agent — allowlist collapses to
"the bound owner," which the protocol enforces by construction). The
conditions: text-only v1; ≤2,000-char chunking; proactive sends treated as
best-effort with visible failure (never silent); `ret=0` without
`message_id` treated as suspect; credentials/cursor/context-tokens
persisted `0600`; exactly one poller. If the live probe shows the server
rejects non-OpenClaw-generation clients (U1) or silent drops are frequent
on a fresh account (U5), fall back to **defer-again** and revisit when
Tencent stabilizes the server contract.

### Unknowns only a live account can resolve

- **U1 — Non-OpenClaw client acceptance.** Which `channel_version` /
  `bot_agent` / `iLink-App-Id` combination does the server accept from a
  standalone anon client? (Try Tencent-spec form `3.x.x/anon-…` +
  `bot_agent "Anon/…"` first; observe `ret` codes.) This is the go/no-go
  question.
- **U2 — `bot_token` lifetime and -14 recovery.** How long until -14, and
  does polling resume successfully after the 1-hour pause with the same
  token, or is re-scan required?
- **U3 — `context_token` window + tokenless sends.** Proactive send
  success vs token age (probe at ~1 h, ~6 h, ~24 h); tokenless text send
  acceptance; the ~10-per-window quota claim.
- **U4 — Size/rate envelope.** True max single-message characters
  (binary-probe 2k/4k/6k) and burst behavior; note `ret=-2` ambiguity
  makes attribution messy — change one variable at a time.
- **U5 — Silent-drop incidence.** Soak: repeated sends over hours/days on
  the test account; count `ret=0`-without-`message_id` responses vs actual
  phone-visible deliveries.
- **U6 — Restart semantics.** Kill mid-poll and mid-processing; restart
  from saved cursor: duplicates? gaps? (Expect framework dedupe to absorb
  duplicates.)
- **U7 — Owner-only enforcement.** Confirm no other sender can reach the
  bot and that a second account cannot add the ClawBot (expected:
  impossible by design).
- **U8 — Binding exclusivity.** Does binding anon displace/prevent a
  simultaneous OpenClaw (or other) binding on the same WeChat account?
  Test only on an account whose existing binding is expendable.
- **U9 — Version floor today.** Current minimum WeChat versions and
  HarmonyOS support may have moved since launch (8.0.70/8.0.69 in Mar 2026).

### Smallest live test that resolves them

A throwaway probe **outside** the repo (scratch script, no anon code):

1. User enables the plugin on a test WeChat account (spare account
   preferred, per U8): update WeChat, **Me → Settings → Plugins →
   WeChat ClawBot**, enable, accept terms (tap Connect).
2. User runs the probe's QR login; scans with WeChat, confirms (+ PIN if
   prompted). Probe prints the credential *shapes* (never commit real
   values) and the granted `baseurl`.
3. User sends a text DM to the "WeChat ClawBot" conversation; probe
   long-polls, prints the raw inbound fields (ids, `context_token`
   presence, item types, `group_id` emptiness — validating §3 mapping),
   and echoes a reply with the echoed token. Repeat with: a >2,000-char
   reply (probe chunks), a quoted reply (check `ref_msg` → `replyToId`),
   a voice message (check transcript), and a delayed proactive send
   (probe sends unprompted after a user-chosen delay — schedule 1 h and
   24 h follow-ups for U3).
4. User restarts the probe mid-poll (U6), then attempts to add the ClawBot
   to a group and has a second account try to find/add it (U7 — expected
   to fail).
5. User leaves the probe soaking for a day with periodic sends (U2/U5),
   recording any `-14` or `ret=0`-without-`message_id` events.

Estimated user time: ~30–45 minutes hands-on, plus leaving the account
alone for the delayed probes. Everything else (U1 acceptance, U3 window,
U4 envelope) is observable from the probe logs.

## 8. Sources

All URLs accessed 2026-12-11.

Primary (Tencent):

1. Tencent/openclaw-weixin — `docs/protocol.md` (client-derived protocol
   reference; server-contract disclaimer quoted in the preamble):
   https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md
2. Tencent/openclaw-weixin — repository README, CHANGELOG, and source
   (`src/api/api.ts`, `src/api/types.ts`, `src/api/session-guard.ts`,
   `src/monitor/monitor.ts`, `src/messaging/inbound.ts`,
   `src/messaging/send.ts`, `src/messaging/reply-progress-sender.ts`,
   `src/auth/login-qr.ts`):
   https://github.com/Tencent/openclaw-weixin
3. Tencent/openclaw-weixin issue #399 (silent-drop reports, Nov–Dec 2026;
   related #280/#310/#371/#379/#387/#398):
   https://github.com/Tencent/openclaw-weixin/issues/399
4. WeChat developer docs — Clawbot-related APIs (QR login wrapper
   returning `bot_token`/`ilink_bot_id`/`ilink_user_id`/`baseurl`):
   https://developers.weixin.qq.com/doc/aispeech/knowledge/openapi/Clawbotrelated.html
5. WeChat developer docs — 知识助理微信连接 (ClawBot scan-login UX):
   https://developers.weixin.qq.com/doc/aispeech/knowledge/user_guide/feature-wechat.html
6. 《微信ClawBot功能使用条款》 full text (mirror; no official standalone
   URL located): https://raw.githubusercontent.com/hao-ji-xing/cc-weixin/main/protocol.md

Secondary / vendor / implementer evidence:

7. IT之家， "腾讯发布微信'龙虾'插件 ClawBot 官方使用教程" (2026-03-22;
   launch date, version floor, in-app path, message-type table incl.
   proactive-send claim): https://www.ithome.com/0/931/431.htm
8. TechWeb via Sina/DoNews/multiple outlets (Tencent's launch statement:
   private channel, no groups, no fees, local-first/privacy, 2026-03-22/23):
   https://finance.sina.com.cn/tech/roll/2026-03-23/doc-inhrxrnc4259110.shtml
9. Coze （扣子） docs — OpenClaw 集成微信 (personal-only, no groups, no
   automation; QR ≈5 min validity): https://docs.coze.cn/tutorial_openclaw_wechat
10. Qwen Code docs — 微信频道 (owner-bot model, DM-only, -14 re-login,
    media/AES, updated 2026-11-13):
    https://qwenlm.github.io/qwen-code-docs/zh/users/features/channels/weixin/
11. OpeniLink docs — 背景知识 (24 h window claim, endpoint list):
    https://openilink.com/docs/guide/background
12. dsh-im-wechat ADR-0015 (measured token ages, 5,000-ok/7,337-rejected
    experiment, ~10-per-window vendor claims, `ret=-2` ambiguity,
    2026-11-11): https://github.com/xbzbing/dsh-im-wechat/blob/master/docs/adr/0015-推送窗口改为24小时.md
13. NousResearch/hermes-agent issue #112709 (`ret=-2 prepare failed`
    controlled stale-token/tokenless experiments, Sep 2026; related
    #82502, #35949, #135921): https://github.com/NousResearch/hermes-agent/issues/112709
14. chenhg5/cc-connect issue #1841 (four failed UI paths to add bot to a
    group, 2026-09-13): https://github.com/chenhg5/cc-connect/issues/1841
15. photon-hq/wechat-ilink-client README + source (standalone TS client;
    drift findings): https://github.com/photon-hq/wechat-ilink-client
16. nightsailer/wechat-clawbot protocol doc (2026-03 analysis; stale
    points noted): https://github.com/nightsailer/wechat-clawbot/blob/master/docs/ilink-protocol.md
17. GitHub repository metadata via API for Tencent/openclaw-weixin,
    photon-hq/wechat-ilink-client, nightsailer/wechat-clawbot,
    daemon365/weixin-clawbot, chenhg5/cc-connect, AstrBotDevs/AstrBot
    (stars/forks/license/last-push used in §6):
    https://api.github.com/repos/{owner}/{repo}
18. Blog analysis of `ret=-2` (single-source ~90 s token claim, treated as
    outlier in §2): https://dxyang42.github.io/2026/07/28/ret-equal-2
