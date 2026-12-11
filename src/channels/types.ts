import type { ProtocolEvent } from "../protocol/index.ts";

/**
 * Shared shapes for the v2 chat channels (0006, 0016). Adapters normalize
 * platform payloads into {@link InboundMessage}; the framework routes them
 * through a {@link ChannelBridge} to the local service and sends replies
 * back through the originating adapter.
 */

/**
 * A memory scope reference, structurally the memory store's scope. The
 * loopback HTTP bridge currently cannot transmit it (see bridge.ts); an
 * in-process bridge can honor it later.
 */
export interface MemoryScopeRef {
  kind: string;
  id: string;
}

export interface InboundMessage {
  platform: string;
  chatId: string;
  topicId?: string;
  senderId: string;
  senderName?: string;
  text: string;
  messageId: string;
  replyToId?: string;
  mentionedBot: boolean;
  isGroup: boolean;
}

export interface OutboundRef {
  chatId: string;
  topicId?: string;
}

export interface ChannelBridge {
  createSession(): Promise<string>;
  send(sessionId: string, text: string, scope?: MemoryScopeRef): Promise<void>;
  subscribe(
    sessionId: string,
    handler: (event: ProtocolEvent) => void,
  ): () => void;
  getState(sessionId: string): Promise<{
    busy: boolean;
    activeWorkItemIds: readonly string[];
  }>;
  cancel(sessionId: string): Promise<boolean>;
}

export interface ChannelAdapterContext {
  bridge: ChannelBridge;
  handleInbound(msg: InboundMessage): Promise<void>;
}

export interface ChannelAdapter {
  platform: string;
  maxMessageLength?: number;
  start(ctx: ChannelAdapterContext): Promise<void>;
  stop(): Promise<void>;
  send(
    ref: OutboundRef,
    text: string,
    opts?: { replyToId?: string },
  ): Promise<void>;
}

export interface AllowlistConfig {
  chatIds?: readonly string[];
  userIds?: readonly string[];
}

export interface ChannelsRuntimeConfig {
  allowlists?: Readonly<Record<string, AllowlistConfig>>;
}

interface ChatRefLike {
  platform: string;
  chatId: string;
  topicId?: string;
  senderId: string;
  isGroup: boolean;
}

/** `platform:chatId[:topicId]` — the key mapping a chat to a session. */
export function chatKeyFor(msg: ChatRefLike): string {
  return msg.topicId !== undefined && msg.topicId.length > 0
    ? `${msg.platform}:${msg.chatId}:${msg.topicId}`
    : `${msg.platform}:${msg.chatId}`;
}

/**
 * Memory scope for a message: groups stay isolated in their chat scope;
 * DMs use the sender's user scope, which the memory hooks mirror into
 * the shared tier so DM facts are findable from other sessions/channels.
 */
export function memoryScopeFor(msg: ChatRefLike): MemoryScopeRef {
  return msg.isGroup
    ? { kind: "chat", id: chatKeyFor(msg) }
    : { kind: "user", id: `${msg.platform}:${msg.senderId}` };
}
