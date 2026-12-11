import type {
  AllowlistConfig,
  ChannelAdapter,
  ChannelBridge,
  InboundMessage,
  OutboundRef,
} from "./types.ts";
import { chatKeyFor, memoryScopeFor } from "./types.ts";
import type { ChannelStore } from "./store.ts";

/**
 * The shared channel framework (V2-01 step 1 + V2-02): dedupe, gates,
 * the deterministic fast path, and the slow path that runs a Router
 * session through the bridge and replies with the completed text.
 *
 * Semantics pinned here:
 * - Dedupe runs before the gates: a processed id is marked first, so a
 *   replay is dropped even when the first delivery was gated out.
 * - Groups only process bot mentions; DMs always process (subject to
 *   the allowlist).
 * - Fast-path slash commands never reach the bridge `send` (except
 *   `/new` creating a session); they must answer without a model.
 * - `handleInbound` never throws: failures are logged (ids only, no
 *   message content) and answered best-effort.
 */

export const HELP_TEXT = [
  "anon channel commands:",
  "/help - show this help",
  "/status - show whether a run is active and how many workers are running",
  "/cancel - cancel the active run",
  "/new - start a fresh session for this chat",
  "/whoami - show platform, chat, and sender ids",
].join("\n");

const DEFAULT_MAX_MESSAGE_LENGTH = 4096;

/**
 * Split `text` into chunks of at most `limit` characters whose
 * concatenation is exactly `text`. Prefers breaking after a paragraph
 * (`\n\n`), then a newline, then a space, and hard-slices lines longer
 * than the limit.
 */
export function chunkMessage(text: string, limit: number): string[] {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError("chunkMessage limit must be a positive integer");
  }
  if (text.length === 0) {
    return [];
  }
  if (text.length <= limit) {
    return [text];
  }
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    const window = remaining.slice(0, limit);
    let end: number;
    const paragraphIndex = window.lastIndexOf("\n\n");
    if (paragraphIndex >= 0) {
      end = paragraphIndex + 2;
    } else {
      const newlineIndex = window.lastIndexOf("\n");
      if (newlineIndex >= 0) {
        end = newlineIndex + 1;
      } else {
        const spaceIndex = window.lastIndexOf(" ");
        end = spaceIndex >= 0 ? spaceIndex + 1 : limit;
      }
    }
    if (end <= 0) {
      end = limit;
    }
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

export interface ChannelRuntimeDeps {
  adapters: readonly ChannelAdapter[];
  bridge: ChannelBridge;
  store: ChannelStore;
  allowlists?: Readonly<Record<string, AllowlistConfig>>;
  logger?: (line: string) => void;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class ChannelRuntime {
  readonly #adapters: readonly ChannelAdapter[];
  readonly #byPlatform = new Map<string, ChannelAdapter>();
  readonly #bridge: ChannelBridge;
  readonly #store: ChannelStore;
  readonly #allowlists: Readonly<Record<string, AllowlistConfig>> | undefined;
  readonly #logger: (line: string) => void;
  readonly #startPromises: Promise<void>[] = [];
  #started = false;
  #stopPromise: Promise<void> | undefined;

  constructor(deps: ChannelRuntimeDeps) {
    this.#adapters = deps.adapters;
    for (const adapter of deps.adapters) {
      this.#byPlatform.set(adapter.platform, adapter);
    }
    this.#bridge = deps.bridge;
    this.#store = deps.store;
    this.#allowlists = deps.allowlists;
    this.#logger = deps.logger ?? ((): void => undefined);
  }

  /**
   * Start every adapter. An adapter's `start` may be long-lived (a
   * polling loop that settles when the adapter stops), so the returned
   * promise is tracked rather than awaited to completion here; a
   * failing start is logged and does not stop the other adapters.
   */
  async start(): Promise<void> {
    if (this.#started) {
      return;
    }
    this.#started = true;
    for (const adapter of this.#adapters) {
      let started: Promise<void>;
      try {
        started = adapter.start({
          bridge: this.#bridge,
          handleInbound: (msg: InboundMessage): Promise<void> =>
            this.handleInbound(msg),
        });
      } catch (error) {
        this.#log(
          `channels: adapter ${adapter.platform} failed to start: ${errorDetail(error)}`,
        );
        continue;
      }
      const tracked = Promise.resolve(started).catch((error: unknown) => {
        this.#log(
          `channels: adapter ${adapter.platform} failed to start: ${errorDetail(error)}`,
        );
      });
      this.#startPromises.push(tracked);
    }
  }

  /** Stop every adapter (idempotent) and await their start promises. */
  stop(): Promise<void> {
    if (this.#stopPromise !== undefined) {
      return this.#stopPromise;
    }
    this.#stopPromise = (async (): Promise<void> => {
      for (const adapter of this.#adapters) {
        try {
          await adapter.stop();
        } catch (error) {
          this.#log(
            `channels: adapter ${adapter.platform} failed to stop: ${errorDetail(error)}`,
          );
        }
      }
      await Promise.allSettled(this.#startPromises);
    })();
    return this.#stopPromise;
  }

  async handleInbound(msg: InboundMessage): Promise<void> {
    // Dedupe check, then mark, then gates: a gated-out message is still
    // recorded as processed so a replay is never reconsidered.
    try {
      if (this.#store.hasProcessed(msg.platform, msg.messageId)) {
        return;
      }
      this.#store.markProcessed(msg.platform, msg.messageId);
    } catch (error) {
      this.#logInbound(msg, `store dedupe failed: ${errorDetail(error)}`);
      return;
    }

    if (msg.isGroup && !msg.mentionedBot) {
      return;
    }
    if (!this.#isAllowlisted(msg)) {
      return;
    }

    const adapter = this.#byPlatform.get(msg.platform);
    if (adapter === undefined) {
      this.#logInbound(msg, "no adapter for platform");
      return;
    }
    const outbound: OutboundRef =
      msg.topicId !== undefined
        ? { chatId: msg.chatId, topicId: msg.topicId }
        : { chatId: msg.chatId };

    try {
      const trimmed = msg.text.trim();
      if (trimmed.startsWith("/")) {
        await this.#handleFastPath(adapter, outbound, msg, trimmed);
        return;
      }
      await this.#handleSlowPath(adapter, outbound, msg);
    } catch (error) {
      this.#logInbound(msg, `handling failed: ${errorDetail(error)}`);
      await this.#reply(adapter, outbound, "(failed to process message)", msg.messageId);
    }
  }

  #isAllowlisted(msg: InboundMessage): boolean {
    const entry =
      this.#allowlists === undefined ? undefined : this.#allowlists[msg.platform];
    if (entry === undefined) {
      // Platform absent from the allowlist config: allow. Adapters only
      // start when their platform is configured.
      return true;
    }
    const chatAllowed =
      entry.chatIds !== undefined && entry.chatIds.includes(msg.chatId);
    const userAllowed =
      entry.userIds !== undefined && entry.userIds.includes(msg.senderId);
    // Either list matching passes; a present entry with both lists
    // empty/absent denies everything.
    return chatAllowed || userAllowed;
  }

  async #handleFastPath(
    adapter: ChannelAdapter,
    outbound: OutboundRef,
    msg: InboundMessage,
    trimmed: string,
  ): Promise<void> {
    const command = (trimmed.split(/\s+/)[0] ?? "").toLowerCase();
    const chatKey = chatKeyFor(msg);
    switch (command) {
      case "/help": {
        await this.#reply(adapter, outbound, HELP_TEXT, msg.messageId);
        return;
      }
      case "/whoami": {
        const text = [
          `platform: ${msg.platform}`,
          `chat: ${msg.chatId}`,
          `sender: ${msg.senderId}`,
        ].join("\n");
        await this.#reply(adapter, outbound, text, msg.messageId);
        return;
      }
      case "/status": {
        const sessionId = this.#store.getSession(chatKey);
        if (sessionId === undefined) {
          await this.#reply(adapter, outbound, "no session yet", msg.messageId);
          return;
        }
        try {
          const state = await this.#bridge.getState(sessionId);
          const text = [
            `busy: ${state.busy ? "yes" : "no"}`,
            `active workers: ${state.activeWorkItemIds.length}`,
          ].join("\n");
          await this.#reply(adapter, outbound, text, msg.messageId);
        } catch (error) {
          this.#logInbound(msg, `status failed: ${errorDetail(error)}`);
          await this.#reply(adapter, outbound, "failed to get status", msg.messageId);
        }
        return;
      }
      case "/cancel": {
        const sessionId = this.#store.getSession(chatKey);
        if (sessionId === undefined) {
          await this.#reply(adapter, outbound, "no active session", msg.messageId);
          return;
        }
        try {
          const cancelled = await this.#bridge.cancel(sessionId);
          await this.#reply(
            adapter,
            outbound,
            cancelled ? "cancelled" : "not running",
            msg.messageId,
          );
        } catch (error) {
          this.#logInbound(msg, `cancel failed: ${errorDetail(error)}`);
          await this.#reply(adapter, outbound, "failed to cancel", msg.messageId);
        }
        return;
      }
      case "/new": {
        this.#store.deleteSession(chatKey);
        const sessionId = await this.#bridge.createSession();
        this.#store.setSession(chatKey, sessionId);
        await this.#reply(adapter, outbound, "started a new session", msg.messageId);
        return;
      }
      default: {
        await this.#reply(
          adapter,
          outbound,
          `unknown command: ${command} (try /help)`,
          msg.messageId,
        );
        return;
      }
    }
  }

  async #handleSlowPath(
    adapter: ChannelAdapter,
    outbound: OutboundRef,
    msg: InboundMessage,
  ): Promise<void> {
    const sessionId = await this.#ensureSession(msg);
    let completedText: string | undefined;
    const unsubscribe = this.#bridge.subscribe(sessionId, (event) => {
      if (event.type === "assistant.completed") {
        completedText = event.text;
      }
    });
    try {
      await this.#bridge.send(sessionId, msg.text, memoryScopeFor(msg));
    } finally {
      unsubscribe();
    }
    if (completedText !== undefined) {
      await this.#reply(adapter, outbound, completedText, msg.messageId);
    } else {
      await this.#reply(adapter, outbound, "(run did not complete)", msg.messageId);
    }
  }

  async #ensureSession(msg: InboundMessage): Promise<string> {
    const chatKey = chatKeyFor(msg);
    const existing = this.#store.getSession(chatKey);
    if (existing !== undefined) {
      return existing;
    }
    const sessionId = await this.#bridge.createSession();
    this.#store.setSession(chatKey, sessionId);
    return sessionId;
  }

  async #reply(
    adapter: ChannelAdapter,
    outbound: OutboundRef,
    text: string,
    replyToId?: string,
  ): Promise<void> {
    const limit =
      adapter.maxMessageLength !== undefined && adapter.maxMessageLength > 0
        ? adapter.maxMessageLength
        : DEFAULT_MAX_MESSAGE_LENGTH;
    let chunks: string[];
    try {
      chunks = chunkMessage(text, limit);
    } catch (error) {
      this.#log(
        `channels: chunking failed platform=${adapter.platform} chat=${outbound.chatId}: ${errorDetail(error)}`,
      );
      return;
    }
    for (const chunk of chunks) {
      try {
        if (replyToId !== undefined) {
          await adapter.send(outbound, chunk, { replyToId });
        } else {
          await adapter.send(outbound, chunk);
        }
      } catch (error) {
        this.#log(
          `channels: send failed platform=${adapter.platform} chat=${outbound.chatId}: ${errorDetail(error)}`,
        );
      }
    }
  }

  #logInbound(msg: InboundMessage, detail: string): void {
    this.#log(
      `channels: platform=${msg.platform} chat=${msg.chatId} sender=${msg.senderId} message=${msg.messageId} ${detail}`,
    );
  }

  #log(line: string): void {
    try {
      this.#logger(line);
    } catch {
      // A faulty logger must never break message handling.
    }
  }
}
