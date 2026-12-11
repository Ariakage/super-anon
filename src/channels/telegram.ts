import type {
  ChannelAdapter,
  ChannelAdapterContext,
  InboundMessage,
  OutboundRef,
} from "./types.ts";

/**
 * Telegram adapter (V2-01): long polling `getUpdates` (no webhook, no
 * public endpoint), plain-text `sendMessage` replies. The bot token
 * lives only in request URLs in memory: it is never logged, and error
 * lines are sanitized of it before reaching the logger.
 */

export interface TelegramBotIdentity {
  id: number;
  username?: string;
}

export interface TelegramAdapterDeps {
  botToken: string;
  fetchFn?: typeof fetch;
  apiBaseUrl?: string;
  pollTimeoutSec?: number;
  limit?: number;
  logger?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  initialOffset?: number;
  onOffset?: (offset: number) => void;
}

const DEFAULT_API_BASE_URL = "https://api.telegram.org";
const DEFAULT_POLL_TIMEOUT_SEC = 30;
const DEFAULT_LIMIT = 100;
const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isIntegerNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

/** Telegram ids arrive as numbers; accept numeric strings too. */
function idToString(value: unknown): string | undefined {
  if (isIntegerNumber(value)) {
    return String(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }
  return undefined;
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Normalize one raw Telegram update into an {@link InboundMessage}.
 * Returns undefined for updates that are not usable text messages
 * (edited messages, channel posts, missing fields, ...); callers still
 * advance the polling offset past them.
 */
export function parseTelegramUpdate(
  raw: unknown,
  bot: TelegramBotIdentity,
): InboundMessage | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const message: unknown = raw["message"];
  if (!isPlainRecord(message)) {
    return undefined;
  }

  const messageId = idToString(message["message_id"]);
  if (messageId === undefined) {
    return undefined;
  }

  const chat: unknown = message["chat"];
  if (!isPlainRecord(chat)) {
    return undefined;
  }
  const chatId = idToString(chat["id"]);
  const chatType: unknown = chat["type"];
  if (chatId === undefined || typeof chatType !== "string" || chatType.length === 0) {
    return undefined;
  }

  const from: unknown = message["from"];
  if (!isPlainRecord(from)) {
    return undefined;
  }
  const senderId = idToString(from["id"]);
  if (senderId === undefined) {
    return undefined;
  }

  const text: unknown = message["text"];
  if (typeof text !== "string") {
    return undefined;
  }

  let replyToId: string | undefined;
  let replyFromId: string | undefined;
  const replyTo: unknown = message["reply_to_message"];
  if (isPlainRecord(replyTo)) {
    replyToId = idToString(replyTo["message_id"]);
    const replyFrom: unknown = replyTo["from"];
    if (isPlainRecord(replyFrom)) {
      replyFromId = idToString(replyFrom["id"]);
    }
  }

  const mentionedByName =
    bot.username !== undefined &&
    bot.username.length > 0 &&
    text.includes(`@${bot.username}`);
  const mentionedByReply =
    replyFromId !== undefined && replyFromId === String(bot.id);

  const senderNameRaw: unknown = from["first_name"];
  const senderName =
    typeof senderNameRaw === "string" && senderNameRaw.length > 0
      ? senderNameRaw
      : undefined;
  const topicId = idToString(message["message_thread_id"]);

  const inbound: InboundMessage = {
    platform: "telegram",
    chatId,
    ...(topicId !== undefined ? { topicId } : {}),
    senderId,
    ...(senderName !== undefined ? { senderName } : {}),
    text,
    messageId,
    ...(replyToId !== undefined ? { replyToId } : {}),
    mentionedBot: mentionedByName || mentionedByReply,
    isGroup: chatType !== "private",
  };
  return inbound;
}

export class TelegramAdapter implements ChannelAdapter {
  readonly platform = "telegram";
  readonly maxMessageLength = 4096;

  readonly #botToken: string;
  readonly #fetchFn: typeof fetch;
  readonly #apiBaseUrl: string;
  readonly #pollTimeoutSec: number;
  readonly #limit: number;
  readonly #logger: ((line: string) => void) | undefined;
  readonly #customSleep: ((ms: number) => Promise<void>) | undefined;
  readonly #onOffset: ((offset: number) => void) | undefined;

  #offset: number;
  #bot: TelegramBotIdentity | undefined;
  #controller: AbortController | undefined;
  #loopPromise: Promise<void> | undefined;
  #stopped = true;

  constructor(deps: TelegramAdapterDeps) {
    if (
      typeof deps.botToken !== "string" ||
      deps.botToken.trim().length === 0
    ) {
      throw new TypeError("TelegramAdapter requires a non-empty botToken");
    }
    this.#botToken = deps.botToken;
    this.#fetchFn = deps.fetchFn ?? fetch;
    const base =
      deps.apiBaseUrl !== undefined && deps.apiBaseUrl.trim().length > 0
        ? deps.apiBaseUrl.replace(/\/+$/, "")
        : DEFAULT_API_BASE_URL;
    this.#apiBaseUrl = base;
    this.#pollTimeoutSec =
      deps.pollTimeoutSec !== undefined &&
      Number.isFinite(deps.pollTimeoutSec) &&
      deps.pollTimeoutSec >= 0
        ? deps.pollTimeoutSec
        : DEFAULT_POLL_TIMEOUT_SEC;
    this.#limit =
      deps.limit !== undefined &&
      Number.isInteger(deps.limit) &&
      deps.limit > 0
        ? deps.limit
        : DEFAULT_LIMIT;
    this.#logger = deps.logger;
    this.#customSleep = deps.sleep;
    this.#onOffset = deps.onOffset;
    this.#offset =
      deps.initialOffset !== undefined &&
      Number.isInteger(deps.initialOffset) &&
      deps.initialOffset >= 0
        ? deps.initialOffset
        : 0;
  }

  /**
   * Start the polling loop. The returned promise resolves when the
   * loop ends (after {@link stop}); callers that run adapters in the
   * background track it rather than awaiting it immediately.
   */
  start(ctx: ChannelAdapterContext): Promise<void> {
    if (this.#loopPromise !== undefined) {
      return this.#loopPromise;
    }
    this.#stopped = false;
    this.#controller = new AbortController();
    const loop = this.#runLoop(ctx);
    this.#loopPromise = loop;
    const clear = (): void => {
      if (this.#loopPromise === loop) {
        this.#loopPromise = undefined;
      }
    };
    void loop.then(clear, clear);
    return loop;
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#controller?.abort();
    const loop = this.#loopPromise;
    if (loop !== undefined) {
      await loop.catch(() => undefined);
    }
  }

  /**
   * Send one message as-is. The framework chunks long text to
   * `maxMessageLength` before calling, so no splitting happens here.
   */
  async send(
    ref: OutboundRef,
    text: string,
    opts?: { replyToId?: string },
  ): Promise<void> {
    if (typeof ref.chatId !== "string" || ref.chatId.trim().length === 0) {
      throw new TypeError("TelegramAdapter.send requires a non-empty chatId");
    }
    const body: Record<string, unknown> = {
      chat_id: ref.chatId,
      text,
    };
    if (opts?.replyToId !== undefined) {
      const replyMessageId = Number(opts.replyToId);
      if (Number.isInteger(replyMessageId)) {
        body["reply_parameters"] = { message_id: replyMessageId };
      }
    }
    const url = `${this.#apiBaseUrl}/bot${this.#botToken}/sendMessage`;
    const response = await this.#fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    await this.#parseApiResponse(response, "sendMessage");
  }

  async #runLoop(ctx: ChannelAdapterContext): Promise<void> {
    const signal = this.#controller?.signal;
    let backoffMs = INITIAL_BACKOFF_MS;
    while (!this.#stopped) {
      try {
        if (this.#bot === undefined) {
          this.#bot = await this.#getMe(signal);
        }
        const bot = this.#bot;
        const updates = await this.#getUpdates(signal);
        backoffMs = INITIAL_BACKOFF_MS;
        for (const rawUpdate of updates) {
          if (this.#stopped) {
            break;
          }
          if (!isPlainRecord(rawUpdate)) {
            continue;
          }
          const updateId: unknown = rawUpdate["update_id"];
          if (!isIntegerNumber(updateId)) {
            continue;
          }
          const inbound = parseTelegramUpdate(rawUpdate, bot);
          if (inbound !== undefined) {
            try {
              await ctx.handleInbound(inbound);
            } catch (error) {
              this.#log(
                `telegram: handling update ${updateId} failed: ${errorDetail(error)}`,
              );
            }
          }
          this.#offset = updateId + 1;
          if (this.#onOffset !== undefined) {
            try {
              this.#onOffset(this.#offset);
            } catch (error) {
              this.#log(
                `telegram: persisting offset ${this.#offset} failed: ${errorDetail(error)}`,
              );
            }
          }
        }
      } catch (error) {
        if (this.#stopped || (signal !== undefined && signal.aborted)) {
          break;
        }
        this.#log(`telegram: polling failed: ${errorDetail(error)}`);
        await this.#wait(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }
  }

  async #getMe(signal?: AbortSignal): Promise<TelegramBotIdentity> {
    const url = `${this.#apiBaseUrl}/bot${this.#botToken}/getMe`;
    const response = await this.#fetchFn(
      url,
      signal !== undefined ? { signal } : {},
    );
    const parsed = await this.#parseApiResponse(response, "getMe");
    const result: unknown = parsed["result"];
    if (!isPlainRecord(result) || !isIntegerNumber(result["id"])) {
      throw new Error("telegram getMe failed: invalid response");
    }
    const username: unknown = result["username"];
    return {
      id: result["id"],
      ...(typeof username === "string" && username.length > 0
        ? { username }
        : {}),
    };
  }

  async #getUpdates(signal?: AbortSignal): Promise<unknown[]> {
    const params = new URLSearchParams({
      timeout: String(this.#pollTimeoutSec),
      limit: String(this.#limit),
      offset: String(this.#offset),
      allowed_updates: JSON.stringify(["message"]),
    });
    const url = `${this.#apiBaseUrl}/bot${this.#botToken}/getUpdates?${params.toString()}`;
    const response = await this.#fetchFn(
      url,
      signal !== undefined ? { signal } : {},
    );
    const parsed = await this.#parseApiResponse(response, "getUpdates");
    const result: unknown = parsed["result"];
    if (!Array.isArray(result)) {
      throw new Error("telegram getUpdates failed: invalid response");
    }
    return result;
  }

  async #parseApiResponse(
    response: Response,
    operation: string,
  ): Promise<Record<string, unknown>> {
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      const status =
        typeof response.status === "number" ? response.status : undefined;
      throw new Error(
        status !== undefined
          ? `telegram ${operation} failed: HTTP ${status}`
          : `telegram ${operation} failed: invalid response`,
      );
    }
    if (isPlainRecord(parsed) && parsed["ok"] === true) {
      return parsed;
    }
    let detail: string | undefined;
    if (isPlainRecord(parsed)) {
      const description: unknown = parsed["description"];
      if (typeof description === "string" && description.length > 0) {
        detail = description;
      }
    }
    const status =
      typeof response.status === "number" ? response.status : undefined;
    throw new Error(
      `telegram ${operation} failed: ${detail ?? (status !== undefined ? `HTTP ${status}` : "invalid response")}`,
    );
  }

  async #wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) {
      return;
    }
    if (this.#customSleep !== undefined) {
      await this.#customSleep(ms);
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #log(line: string): void {
    if (this.#logger === undefined) {
      return;
    }
    try {
      this.#logger(this.#sanitize(line));
    } catch {
      // A faulty logger must never break the polling loop.
    }
  }

  #sanitize(line: string): string {
    if (this.#botToken.length === 0) {
      return line;
    }
    return line.split(this.#botToken).join("[redacted]");
  }
}
