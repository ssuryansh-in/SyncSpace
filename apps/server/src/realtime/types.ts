import type { ProjectEvent } from "../db/schema/index.js";

// ============================================================================
// WebSocket Close Protocol Codes & Constants
// ============================================================================

export const CloseCode = {
  NORMAL_CLOSURE: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  SESSION_REVOKED: 4401,
  AUTH_TIMEOUT: 4403,
  RATE_LIMITED: 4429,
} as const;

export type CloseCode = (typeof CloseCode)[keyof typeof CloseCode];

/**
 * Maximum UTF-8 byte length for a WebSocket close reason payload (RFC 6455 §5.5.1).
 * Control frame payload max is 125 bytes, minus 2 bytes for the status code = 123 bytes.
 */
export const MAX_CLOSE_REASON_BYTES = 123;

/**
 * Truncates an arbitrary close reason string so that its UTF-8 encoding does not exceed 123 bytes.
 */
export function truncateCloseReason(reason: string): string {
  const buf = Buffer.from(reason, "utf8");
  if (buf.length <= MAX_CLOSE_REASON_BYTES) {
    return reason;
  }
  let sliceLen = 120;
  let truncated = buf.subarray(0, sliceLen).toString("utf8");
  while (Buffer.byteLength(truncated + "...", "utf8") > MAX_CLOSE_REASON_BYTES && sliceLen > 0) {
    sliceLen--;
    truncated = buf.subarray(0, sliceLen).toString("utf8");
  }
  return truncated + "...";
}

// ============================================================================
// Canonical Wire Event Model
// ============================================================================

/**
 * Canonical wire envelope for domain project events delivered to clients.
 * Dates are serialized strictly to ISO-8601 strings.
 */
export interface WireProjectEvent {
  id: string;
  projectId: string;
  seq: number;
  actorId: string;
  eventType: string;
  entityType: string;
  entityId: string;
  payload: Record<string, unknown>;
  createdAt: string; // ISO-8601 string representation
}

/**
 * Serializes an in-memory/database ProjectEvent into the canonical wire format.
 */
export function serializeProjectEvent(event: ProjectEvent): WireProjectEvent {
  const createdAtStr =
    event.createdAt instanceof Date
      ? event.createdAt.toISOString()
      : typeof event.createdAt === "string"
        ? new Date(event.createdAt).toISOString()
        : new Date().toISOString();

  return {
    id: event.id,
    projectId: event.projectId,
    seq: event.seq,
    actorId: event.actorId,
    eventType: event.eventType,
    entityType: event.entityType,
    entityId: event.entityId,
    payload: event.payload,
    createdAt: createdAtStr,
  };
}

// ============================================================================
// Client -> Server Frame Types
// ============================================================================

export interface ClientSubscribeFrame {
  action: "subscribe";
  projectId: string;
  fromSeq?: number | undefined;
}

export interface ClientUnsubscribeFrame {
  action: "unsubscribe";
  projectId: string;
}

export interface ClientPingFrame {
  action: "ping";
  timestamp?: number | undefined;
}

export type ClientFrame =
  | ClientSubscribeFrame
  | ClientUnsubscribeFrame
  | ClientPingFrame;

// ============================================================================
// Server -> Client Frame Types
// ============================================================================

export interface ServerSubscribedFrame {
  type: "subscribed";
  projectId: string;
  currentSeq: number;
}

export interface ServerUnsubscribedFrame {
  type: "unsubscribed";
  projectId: string;
}

export interface ServerEventFrame {
  type: "event";
  event: WireProjectEvent;
}

export interface ServerPongFrame {
  type: "pong";
  timestamp: number;
}

export interface ServerErrorFrame {
  type: "error";
  code: string;
  message: string;
  details?: Record<string, unknown> | undefined;
}

export type ServerFrame =
  | ServerSubscribedFrame
  | ServerUnsubscribedFrame
  | ServerEventFrame
  | ServerPongFrame
  | ServerErrorFrame;

// ============================================================================
// Stage 1: Outbound Writer & Accounting Types
// ============================================================================

export type AccountingPhase =
  | "UNALLOCATED"
  | "QUEUED"
  | "IN_FLIGHT"
  | "RELEASED";

export type SendInvocationPhase =
  | "INITIAL"
  | "INVOKING"
  | "CALLBACK_OBSERVED"
  | "RETURNED"
  | "THREW"
  | "SETTLED";

export const WRITER_LIMITS = {
  MAX_CONNECTION_OPERATIONS: 100,
  MAX_CONNECTION_PENDING_BYTES: 256 * 1024, // 262,144 bytes (256 KB)
  MAX_AGGREGATE_PENDING_BYTES: 1024 * 1024, // 1,048,576 bytes (1 MB)
  PHYSICAL_BACKLOG_LIMIT: 1024 * 1024, // 1,048,576 bytes (1 MB)
  DISPATCH_BUDGET: 50, // operations per synchronous pump turn
  BACKPRESSURE_CHECK_INTERVAL_MS: 50, // 50 ms
  WRITE_TIMEOUT_MS: 5_000, // 5,000 ms
} as const;

export interface ConnectionWriterLimits {
  readonly maxConnectionOperations?: number;
  readonly maxConnectionPendingBytes?: number;
  readonly physicalBacklogLimit?: number;
  readonly dispatchBudget?: number;
  readonly backpressureCheckIntervalMs?: number;
  readonly writeTimeoutMs?: number;
}

export interface MinimalWebSocket {
  readonly bufferedAmount: number;
  readonly readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
}

export interface AggregateAccountingTracker {
  readonly currentBytes: number;
  readonly maxBytes: number;
  canAdmit(bytes: number): boolean;
  allocate(bytes: number): void;
  release(bytes: number): void;
}

export interface ApplicationFrameOperation {
  readonly id: string;
  readonly frame: ServerFrame;
  readonly serialized: string;
  readonly byteLength: number;
  accountingPhase: AccountingPhase;
  sendPhase: SendInvocationPhase;
  readonly enqueuedAt: number;
  dispatchedAt?: number | undefined;
  timeoutTimer?: ReturnType<typeof setTimeout> | undefined;
  resolve: () => void;
  reject: (err: Error) => void;
  readonly promise: Promise<void>;
}

// ============================================================================
// Stage 2: Connection Lifecycle & Teardown Types
// ============================================================================

export type ConnectionLifecycleState =
  | "OPEN"
  | "CLOSING"
  | "TERMINAL";

export type CloseInitiator =
  | "SERVER_GRACEFUL"
  | "PEER"
  | "SECURITY_TERMINAL"
  | "ABRUPT_FAILURE";

export interface LifecycleWebSocket extends MinimalWebSocket {
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  removeListener(event: string, listener: (...args: any[]) => void): this;
}

export interface TerminationState {
  terminationInProgress: boolean;
  terminationAttemptCount: number;
  terminationCallReturned: boolean;
  terminationCallThrew: boolean;
  terminationFailure: Error | null;
  terminationRetryTimer: NodeJS.Timeout | null;
  nativeCloseObserved: boolean;
}

export const LIFECYCLE_DEFAULTS = {
  DRAIN_TIMEOUT_MS: 5_000,
  CLOSE_HANDSHAKE_TIMEOUT_MS: 1_000,
  MAX_TERMINATION_ATTEMPTS: 3,
  TERMINATION_RETRY_INTERVAL_MS: 100,
} as const;

export interface ConnectionLifecycleLimits {
  readonly drainTimeoutMs?: number;
  readonly closeHandshakeTimeoutMs?: number;
  readonly maxTerminationAttempts?: number;
  readonly terminationRetryIntervalMs?: number;
}

export interface ConnectionLifecycleOptions {
  readonly id?: string;
  readonly socket: LifecycleWebSocket;
  readonly writer: import("./connection-writer.js").ConnectionWriter;
  readonly limits?: ConnectionLifecycleLimits;
  readonly onTerminal?: (reason: string) => void;
  readonly onDiagnostic?: (context: string, error: unknown) => void;
}

// ============================================================================
// Stage 3: Heartbeat & Session Supervision Types
// ============================================================================

export type HeartbeatState =
  | "IDLE"
  | "AWAITING_PONG"
  | "STOPPED";

export interface HeartbeatWebSocket extends LifecycleWebSocket {
  ping(data?: unknown, mask?: boolean, cb?: (err?: Error) => void): void;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "pong", listener: (data: Buffer) => void): this;
  on(event: string, listener: (...args: any[]) => void): this;
  removeListener(event: string, listener: (...args: any[]) => void): this;
}

export const HEARTBEAT_DEFAULTS = {
  HEARTBEAT_INTERVAL_MS: 30_000,
  PONG_TIMEOUT_MS: 10_000,
} as const;

export interface HeartbeatLimits {
  readonly heartbeatIntervalMs?: number;
  readonly pongTimeoutMs?: number;
}

export interface HeartbeatSupervisorOptions {
  readonly socket: HeartbeatWebSocket;
  readonly lifecycle: import("./connection-lifecycle.js").ConnectionLifecycle;
  readonly writer?: import("./connection-writer.js").ConnectionWriter;
  readonly limits?: HeartbeatLimits;
  readonly onDiagnostic?: (context: string, error: unknown) => void;
  readonly autoStart?: boolean;
}

// ============================================================================
// Stage 4: Subscriptions & DeliveryEngine Multiplexing Types
// ============================================================================

export type SubscriptionState = "INITIALIZING" | "ACTIVE" | "CLOSING" | "CLOSED";

export const SUBSCRIPTION_DEFAULTS = {
  MAX_SUBSCRIPTIONS_PER_CONNECTION: 20,
  MAX_INITIALIZATION_BUFFER_SIZE: 100,
} as const;

export interface SubscriptionLimits {
  readonly maxSubscriptionsPerConnection?: number;
  readonly maxInitializationBufferSize?: number;
}

export interface DeliveryEngineLike {
  subscribeProject(
    projectId: string,
    subscriber: import("../services/delivery.js").ProjectSubscriber,
    options?: import("../services/delivery.js").SubscribeProjectOptions
  ): Promise<import("../services/delivery.js").SubscribeProjectResult>;
  unsubscribeProject(projectId: string, subscriberId: string): void;
}

export interface ActiveSubscription {
  readonly id: string;
  readonly projectId: string;
  readonly workspaceId: string;
  state: SubscriptionState;
  currentSeq: number;
  readonly initializationBuffer: WireProjectEvent[];
  readonly createdAt: number;
}

export interface SubscriptionCoordinatorOptions {
  readonly connectionId: string;
  readonly userId: string;
  readonly workspaceId?: string;
  readonly writer: import("./connection-writer.js").ConnectionWriter;
  readonly lifecycle: import("./connection-lifecycle.js").ConnectionLifecycle;
  readonly deliveryEngine: DeliveryEngineLike;
  readonly limits?: SubscriptionLimits;
  readonly resolveWorkspaceId?: (projectId: string) => Promise<string | null>;
  readonly onDiagnostic?: (context: string, error: unknown) => void;
}

// ============================================================================
// Stage 5: WebSocket Gateway, Authentication & Origin Types
// ============================================================================

export interface SessionRevalidatorOptions {
  readonly connectionId: string;
  readonly lifecycle: import("./connection-lifecycle.js").ConnectionLifecycle;
  readonly revalidateSession: () => Promise<{ valid: boolean; error?: unknown }>;
  readonly intervalMs?: number | undefined;
  readonly maxConsecutiveFailures?: number | undefined;
  readonly autoStart?: boolean | undefined;
  readonly onDiagnostic?: ((context: string, error: unknown) => void) | undefined;
}

export interface ConnectionContext {
  readonly id: string;
  readonly userId: string;
  readonly socket: LifecycleWebSocket;
  readonly writer: import("./connection-writer.js").ConnectionWriter;
  readonly lifecycle: import("./connection-lifecycle.js").ConnectionLifecycle;
  readonly heartbeat: import("./heartbeat-supervisor.js").HeartbeatSupervisor;
  readonly coordinator: import("./subscription-coordinator.js").SubscriptionCoordinator;
  readonly sessionRevalidator: import("./session-supervisor.js").SessionRevalidator;
  readonly createdAt: number;
}

export interface GatewayLimits {
  readonly writer?: ConnectionWriterLimits | undefined;
  readonly lifecycle?: ConnectionLifecycleLimits | undefined;
  readonly heartbeat?: HeartbeatLimits | undefined;
  readonly subscription?: SubscriptionLimits | undefined;
  readonly sessionRevalidationIntervalMs?: number | undefined;
  readonly shutdownTimeoutMs?: number | undefined;
  readonly maxConnections?: number | undefined;
}

export interface WebSocketGatewayOptions {
  readonly auth: {
    readonly api: {
      getSession: (options: { headers: Headers }) => Promise<{
        user: { id: string; [key: string]: unknown };
        session: { id: string; expiresAt?: Date; [key: string]: unknown };
      } | null>;
    };
  };
  readonly deliveryEngine: DeliveryEngineLike;
  readonly allowedOrigins?: Set<string> | string[] | string | undefined;
  readonly db?: import("../db/index.js").Database | undefined;
  readonly path?: string | undefined;
  readonly limits?: GatewayLimits | undefined;
  readonly maxConnections?: number | undefined;
  readonly resolveWorkspaceId?: ((projectId: string, userId: string) => Promise<string | null>) | undefined;
  readonly onDiagnostic?: ((context: string, error: unknown) => void) | undefined;
}


