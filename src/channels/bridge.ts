import type { SessionClient } from "../client/index.ts";
import type {
  ChannelBridge,
  MemoryScopeRef,
} from "./types.ts";

/**
 * A {@link ChannelBridge} over the loopback {@link SessionClient}: the
 * channels run as a client of the resident `anon serve` (0012), exactly
 * like the CLI and TUI.
 *
 * Scope: `SendMessageRequest.memoryScope` exists on the wire contract,
 * so a scope passed to `send` is forwarded verbatim; without one the
 * body carries only `content` and the server applies its default.
 */
export function createSessionClientBridge(client: SessionClient): ChannelBridge {
  return {
    async createSession(): Promise<string> {
      const response = await client.createSession({});
      const sessionId: unknown = response.session?.id;
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new Error("session client returned no session id when creating a session");
      }
      return sessionId;
    },
    async send(
      sessionId: string,
      text: string,
      scope?: MemoryScopeRef,
    ): Promise<void> {
      await client.sendMessage(sessionId, {
        content: text,
        ...(scope !== undefined ? { memoryScope: scope } : {}),
      });
    },
    subscribe(sessionId, handler) {
      const subscription = client.subscribeEvents(sessionId, handler);
      return (): void => {
        // Fire-and-forget: the bridge contract is a synchronous
        // unsubscribe, the client's close settles asynchronously.
        void subscription.unsubscribe().catch(() => undefined);
      };
    },
    async getState(sessionId: string) {
      const response = await client.getSessionState(sessionId);
      return {
        busy: response.busy === true,
        activeWorkItemIds: response.activeWorkItemIds ?? [],
      };
    },
    async cancel(sessionId: string): Promise<boolean> {
      const response = await client.cancelSession(sessionId);
      return response.cancelled === true;
    },
  };
}
