/**
 * Session API types shared by the runtime, the local service, and every
 * client (0011). These describe the wire shapes only; the serving and
 * client implementations live in their own zones.
 */

export interface Session {
  id: string;
  title?: string;
  status: "active" | "closed";
  /** ISO 8601 timestamp. */
  createdAt: string;
  /** ISO 8601 timestamp. */
  updatedAt: string;
}

export interface CreateSessionRequest {
  title?: string;
}

export interface CreateSessionResponse {
  session: Session;
}

export interface ListSessionsResponse {
  sessions: readonly Session[];
}

export interface SendMessageRequest {
  content: string;
  /**
   * Optional memory scope for this run (chat channels pass their
   * per-chat/per-user scope so recording/recall land in the right
   * tier). Absent means the store's `local` default.
   */
  memoryScope?: import("./models.ts").MemoryScopeRef;
}

export interface SendMessageResponse {
  sessionId: string;
}

export interface CancelSessionResponse {
  sessionId: string;
  cancelled: boolean;
}

export interface GetSessionStateResponse {
  session: Session;
  busy: boolean;
  activeWorkItemIds: readonly string[];
}

export interface ProtocolErrorBody {
  code: string;
  message: string;
}

export interface ProtocolError {
  error: ProtocolErrorBody;
}
