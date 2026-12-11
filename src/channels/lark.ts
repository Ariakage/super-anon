import {
  Client,
  Domain,
  EventDispatcher,
  LoggerLevel,
  WSClient,
} from "@larksuiteoapi/node-sdk";
import type {
  ChannelAdapter,
  ChannelAdapterContext,
  InboundMessage,
  OutboundRef,
} from "./types.ts";

/**
 * Lark (Feishu) adapter (V2-01): inbound events over the WebSocket
 * long connection (`im.message.receive_v1`, no public callback URL),
 * outbound text via the reply-message API. The app secret lives only
 * in memory inside the SDK clients: it is never logged, and log lines
 * are sanitized of it before reaching the logger.
 */

export interface LarkRestClient {
  replyMessage(messageId: string, text: string): Promise<void>;
  createChatMessage(chatId: string, text: string): Promise<void>;
}

export interface LarkWsHandle {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type LarkWsFactory = (handlers: {
  onEvent(raw: unknown): void;
}) => LarkWsHandle;

export interface LarkAdapterDeps {
  appId: string;
  appSecret: string;
  region?: "feishu" | "lark";
  logger?: (line: string) => void;
  restClient?: LarkRestClient;
  wsFactory?: LarkWsFactory;
  maxMessageLength?: number;
}

const DEFAULT_MAX_MESSAGE_LENGTH = 4000;

// The SDK maps loggerLevel 0 ("fatal") back to its info default
// internally, so a silent logger is what actually keeps it quiet.
const SILENT_SDK_LOGGER = {
  error: (): void => {},
  warn: (): void => {},
  info: (): void => {},
  debug: (): void => {},
  trace: (): void => {},
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ParsedMention {
  key?: string;
  name?: string;
  appId?: string;
  openId?: string;
}

/**
 * Normalize one raw Lark message event into an {@link InboundMessage}.
 * Accepts both the webhook shape (`{ event: { sender, message } }`)
 * and the shape the SDK's `EventDispatcher` actually hands handlers
 * (sender/message flattened to the top level). Returns undefined for
 * anything that is not a usable text message.
 */
export function parseLarkEvent(
  raw: unknown,
  botAppId: string,
): InboundMessage | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const nested: unknown = raw["event"];
  const event: Record<string, unknown> = isPlainRecord(nested) ? nested : raw;

  const message: unknown = event["message"];
  if (!isPlainRecord(message)) {
    return undefined;
  }
  if (message["message_type"] !== "text") {
    return undefined;
  }
  const messageId = nonEmptyString(message["message_id"]);
  const chatId = nonEmptyString(message["chat_id"]);
  const chatType = nonEmptyString(message["chat_type"]);
  const contentRaw: unknown = message["content"];
  if (
    messageId === undefined ||
    chatId === undefined ||
    chatType === undefined ||
    typeof contentRaw !== "string"
  ) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(contentRaw);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) {
    return undefined;
  }
  const textRaw: unknown = parsed["text"];
  if (typeof textRaw !== "string") {
    return undefined;
  }
  let text = textRaw;

  const mentions: ParsedMention[] = [];
  const mentionsRaw: unknown = message["mentions"];
  if (Array.isArray(mentionsRaw)) {
    for (const entry of mentionsRaw) {
      if (!isPlainRecord(entry)) {
        continue;
      }
      const idRaw: unknown = entry["id"];
      const id = isPlainRecord(idRaw) ? idRaw : undefined;
      const key = nonEmptyString(entry["key"]);
      const name = nonEmptyString(entry["name"]);
      const appId = id !== undefined ? nonEmptyString(id["app_id"]) : undefined;
      const openId =
        id !== undefined ? nonEmptyString(id["open_id"]) : undefined;
      mentions.push({
        ...(key !== undefined ? { key } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(appId !== undefined ? { appId } : {}),
        ...(openId !== undefined ? { openId } : {}),
      });
    }
  }

  let mentionedBot = false;
  for (const mention of mentions) {
    if (
      botAppId.length > 0 &&
      (mention.appId === botAppId || mention.openId === botAppId)
    ) {
      mentionedBot = true;
    }
    if (mention.key !== undefined) {
      text = text
        .split(mention.key)
        .join(mention.name !== undefined ? `@${mention.name}` : "");
    }
  }

  let senderId = "unknown";
  const sender: unknown = event["sender"];
  if (isPlainRecord(sender)) {
    const senderIdRaw: unknown = sender["sender_id"];
    if (isPlainRecord(senderIdRaw)) {
      senderId =
        nonEmptyString(senderIdRaw["open_id"]) ??
        nonEmptyString(senderIdRaw["user_id"]) ??
        "unknown";
    }
  }

  const topicId = nonEmptyString(message["root_id"]);
  const replyToId = nonEmptyString(message["parent_id"]);

  return {
    platform: "lark",
    chatId,
    ...(topicId !== undefined ? { topicId } : {}),
    senderId,
    text,
    messageId,
    ...(replyToId !== undefined ? { replyToId } : {}),
    mentionedBot,
    isGroup: chatType !== "p2p",
  };
}

export class LarkAdapter implements ChannelAdapter {
  readonly platform = "lark";
  readonly maxMessageLength: number;

  readonly #appId: string;
  readonly #appSecret: string;
  readonly #domain: Domain;
  readonly #logger: ((line: string) => void) | undefined;
  readonly #wsFactory: LarkWsFactory;

  #restClient: LarkRestClient | undefined;
  #wsHandle: LarkWsHandle | undefined;

  constructor(deps: LarkAdapterDeps) {
    if (typeof deps.appId !== "string" || deps.appId.trim().length === 0) {
      throw new TypeError("LarkAdapter requires a non-empty appId");
    }
    if (
      typeof deps.appSecret !== "string" ||
      deps.appSecret.trim().length === 0
    ) {
      throw new TypeError("LarkAdapter requires a non-empty appSecret");
    }
    this.#appId = deps.appId;
    this.#appSecret = deps.appSecret;
    this.#domain = deps.region === "lark" ? Domain.Lark : Domain.Feishu;
    this.#logger = deps.logger;
    this.maxMessageLength =
      deps.maxMessageLength !== undefined &&
      Number.isInteger(deps.maxMessageLength) &&
      deps.maxMessageLength > 0
        ? deps.maxMessageLength
        : DEFAULT_MAX_MESSAGE_LENGTH;
    this.#restClient = deps.restClient;
    this.#wsFactory =
      deps.wsFactory ??
      ((handlers) => this.#createSdkWsHandle(handlers));
  }

  /**
   * Start the WebSocket long connection and resolve once the SDK
   * client has started. The connection (and its reconnect loop) is
   * owned by the SDK client afterwards; the framework tracks this
   * promise but does not need it to stay pending, and {@link stop}
   * closes the connection.
   */
  async start(ctx: ChannelAdapterContext): Promise<void> {
    if (this.#wsHandle !== undefined) {
      return;
    }
    const handle = this.#wsFactory({
      onEvent: (raw: unknown): void => {
        const msg = parseLarkEvent(raw, this.#appId);
        if (msg === undefined) {
          return;
        }
        void ctx.handleInbound(msg).catch((error: unknown) => {
          this.#log(
            `lark: handling message ${msg.messageId} failed: ${errorDetail(error)}`,
          );
        });
      },
    });
    this.#wsHandle = handle;
    try {
      await handle.start();
    } catch (error) {
      if (this.#wsHandle === handle) {
        this.#wsHandle = undefined;
      }
      throw error;
    }
  }

  /** Close the WebSocket connection. Idempotent and best-effort. */
  async stop(): Promise<void> {
    const handle = this.#wsHandle;
    if (handle === undefined) {
      return;
    }
    this.#wsHandle = undefined;
    try {
      await handle.stop();
    } catch (error) {
      this.#log(`lark: stopping websocket failed: ${errorDetail(error)}`);
    }
  }

  /**
   * Send text to a chat: as a reply to the triggering message when
   * `opts.replyToId` is given (the framework's normal path), otherwise
   * as a standalone chat message. REST errors propagate to the
   * framework logger.
   */
  async send(
    ref: OutboundRef,
    text: string,
    opts?: { replyToId?: string },
  ): Promise<void> {
    const replyToId = opts?.replyToId;
    if (typeof replyToId === "string" && replyToId.length > 0) {
      await this.#getRestClient().replyMessage(replyToId, text);
      return;
    }
    await this.#getRestClient().createChatMessage(ref.chatId, text);
  }

  #getRestClient(): LarkRestClient {
    if (this.#restClient !== undefined) {
      return this.#restClient;
    }
    const client = new Client({
      appId: this.#appId,
      appSecret: this.#appSecret,
      domain: this.#domain,
      loggerLevel: LoggerLevel.fatal,
      logger: SILENT_SDK_LOGGER,
    });
    const restClient: LarkRestClient = {
      replyMessage: async (
        messageId: string,
        text: string,
      ): Promise<void> => {
        const response = await client.im.v1.message.reply({
          path: { message_id: messageId },
          data: { content: JSON.stringify({ text }), msg_type: "text" },
        });
        const code: unknown = response.code;
        if (code !== 0) {
          const detail =
            typeof response.msg === "string" && response.msg.length > 0
              ? response.msg
              : "unknown error";
          throw new Error(
            `lark message reply failed (code ${String(code)}): ${detail}`,
          );
        }
      },
      createChatMessage: async (
        chatId: string,
        text: string,
      ): Promise<void> => {
        const response = await client.im.v1.message.create({
          params: { receive_id_type: "chat_id" },
          data: {
            receive_id: chatId,
            content: JSON.stringify({ text }),
            msg_type: "text",
          },
        });
        const code: unknown = response.code;
        if (code !== 0) {
          const detail =
            typeof response.msg === "string" && response.msg.length > 0
              ? response.msg
              : "unknown error";
          throw new Error(
            `lark message create failed (code ${String(code)}): ${detail}`,
          );
        }
      },
    };
    this.#restClient = restClient;
    return restClient;
  }

  #createSdkWsHandle(handlers: {
    onEvent(raw: unknown): void;
  }): LarkWsHandle {
    const wsClient = new WSClient({
      appId: this.#appId,
      appSecret: this.#appSecret,
      domain: this.#domain,
      loggerLevel: LoggerLevel.fatal,
      logger: SILENT_SDK_LOGGER,
      onError: (error: Error): void => {
        this.#log(`lark: websocket connection failed: ${error.message}`);
      },
    });
    const eventDispatcher = new EventDispatcher({
      loggerLevel: LoggerLevel.fatal,
      logger: SILENT_SDK_LOGGER,
    });
    eventDispatcher.register({
      "im.message.receive_v1": async (param: unknown): Promise<void> => {
        handlers.onEvent(param);
      },
    });
    return {
      start: async (): Promise<void> => {
        await wsClient.start({ eventDispatcher });
      },
      stop: async (): Promise<void> => {
        // WSClient.close() is synchronous in the installed SDK.
        wsClient.close();
      },
    };
  }

  #log(line: string): void {
    if (this.#logger === undefined) {
      return;
    }
    try {
      this.#logger(this.#sanitize(line));
    } catch {
      // A faulty logger must never break message handling.
    }
  }

  #sanitize(line: string): string {
    if (this.#appSecret.length === 0) {
      return line;
    }
    return line.split(this.#appSecret).join("[redacted]");
  }
}
