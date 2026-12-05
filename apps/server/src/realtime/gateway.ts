import type * as http from "node:http";
import type * as net from "node:net";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  CloseCode,
  type ConnectionContext,
  type DeliveryEngineLike,
  type GatewayLimits,
  type WebSocketGatewayOptions,
  type ClientFrame,
} from "./types.js";
import {
  BackpressureError,
  RealtimeErrorCode,
  RealtimeProtocolError,
} from "./errors.js";
import { parseClientFrameJson } from "./schemas.js";
import {
  nodeHeadersToWebHeaders,
  parseAllowedOrigins,
  validateOrigin,
} from "./origin.js";
import { ConnectionWriter } from "./connection-writer.js";
import { ConnectionLifecycle } from "./connection-lifecycle.js";
import { HeartbeatSupervisor } from "./heartbeat-supervisor.js";
import { SubscriptionCoordinator } from "./subscription-coordinator.js";
import { SessionRevalidator } from "./session-supervisor.js";
import { ConnectionRegistry } from "./connection-registry.js";
import { ProjectService } from "../services/project.js";

/**
 * Rejects an HTTP upgrade request with a standardized HTTP status code and closes the socket.
 */
export function rejectUpgrade(
  socket: net.Socket,
  statusCode: number,
  statusText: string,
  body?: string
): void {
  if (socket.destroyed) return;
  const content = body ?? statusText;
  const response =
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
    `Connection: close\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\n` +
    `Content-Length: ${Buffer.byteLength(content, "utf8")}\r\n` +
    `\r\n` +
    content;

  try {
    if (socket.writable) {
      socket.write(response, () => {
        try {
          socket.destroy();
        } catch {
          // Socket disposal errors safely ignored
        }
      });
    } else {
      socket.destroy();
    }
  } catch {
    try {
      socket.destroy();
    } catch {
      // Socket disposal errors safely ignored
    }
  }
}

export const DEFAULT_MAX_CONNECTIONS = 1000;

/**
 * Production-ready WebSocket Gateway for SyncSpace.
 *
 * Responsibilities:
 * 1. HTTP Upgrade routing on /api/ws with strict path and method checks.
 * 2. Strict RFC 6454 Origin validation against configurable allowlist.
 * 3. Better Auth session authentication with safe header normalization.
 * 4. Per-connection component lifecycle instantiation (Writer, Lifecycle, Heartbeat, Subscription, Session).
 * 5. Inbound protocol message validation and routing with backpressure termination.
 * 6. Periodic session revalidation with transient error tolerance.
 * 7. Identity-safe connection registry with capacity accounting and admission limits.
 * 8. Bounded graceful server shutdown with deterministic race-safe admission closure.
 */
export class WebSocketGateway {
  public readonly path: string;
  public readonly allowedOrigins: Set<string>;
  public readonly registry: ConnectionRegistry;
  public readonly limits: Required<GatewayLimits>;
  public readonly maxConnections: number;

  private readonly auth: WebSocketGatewayOptions["auth"];
  private readonly deliveryEngine: DeliveryEngineLike;
  private readonly db?: import("../db/index.js").Database | undefined;
  private readonly customResolveWorkspaceId?:
    | ((projectId: string, userId: string) => Promise<string | null>)
    | undefined;
  private readonly _onDiagnostic?:
    | ((context: string, error: unknown) => void)
    | undefined;

  public readonly wss: WebSocketServer;
  private _isShuttingDown = false;
  private _connectionSeq = 0;
  private _pendingReservations = 0;
  private readonly _pendingSockets = new Set<net.Socket>();

  constructor(options: WebSocketGatewayOptions) {
    this.auth = options.auth;
    this.deliveryEngine = options.deliveryEngine;
    this.db = options.db;
    this.customResolveWorkspaceId = options.resolveWorkspaceId;
    this._onDiagnostic = options.onDiagnostic;
    this.path = options.path ?? "/api/ws";
    this.allowedOrigins = parseAllowedOrigins(options.allowedOrigins);
    this.registry = new ConnectionRegistry();

    const rawMaxConns =
      options.maxConnections ?? options.limits?.maxConnections;
    if (rawMaxConns !== undefined) {
      if (!Number.isSafeInteger(rawMaxConns) || rawMaxConns <= 0) {
        throw new TypeError(
          `maxConnections must be a positive safe integer, received: ${rawMaxConns}`
        );
      }
      this.maxConnections = rawMaxConns;
    } else {
      this.maxConnections = DEFAULT_MAX_CONNECTIONS;
    }

    this.limits = {
      writer: options.limits?.writer ?? {},
      lifecycle: options.limits?.lifecycle ?? {},
      heartbeat: options.limits?.heartbeat ?? {},
      subscription: options.limits?.subscription ?? {},
      sessionRevalidationIntervalMs:
        options.limits?.sessionRevalidationIntervalMs ?? 60_000,
      shutdownTimeoutMs: options.limits?.shutdownTimeoutMs ?? 5_000,
      maxConnections: this.maxConnections,
    };

    this.wss = new WebSocketServer({ noServer: true });
  }

  get isShuttingDown(): boolean {
    return this._isShuttingDown;
  }

  get activeConnectionsCount(): number {
    return this.registry.size;
  }

  get pendingReservationsCount(): number {
    return this._pendingReservations;
  }

  get totalAdmittedCount(): number {
    return this.registry.size + this._pendingReservations;
  }

  /**
   * Handles an incoming Node HTTP upgrade request.
   */
  public async handleUpgrade(
    req: http.IncomingMessage,
    socket: net.Socket,
    head: Buffer
  ): Promise<void> {
    // 1. Guard against upgrades during server shutdown
    if (this._isShuttingDown) {
      rejectUpgrade(
        socket,
        503,
        "Service Unavailable",
        "Server is shutting down"
      );
      return;
    }

    // 2. Capacity admission check: active connections + in-flight reservations
    if (this.registry.size + this._pendingReservations >= this.maxConnections) {
      rejectUpgrade(
        socket,
        503,
        "Service Unavailable",
        "Connection capacity reached"
      );
      return;
    }

    // 3. Atomically reserve capacity slot for this in-flight admission
    this._pendingReservations++;
    let reservationReleased = false;

    const releaseReservation = () => {
      if (!reservationReleased) {
        reservationReleased = true;
        socket.off("close", onSocketAbort);
        socket.off("error", onSocketAbort);
        this._pendingSockets.delete(socket);
        this._pendingReservations = Math.max(0, this._pendingReservations - 1);
      }
    };

    const onSocketAbort = () => {
      releaseReservation();
    };

    socket.once("close", onSocketAbort);
    socket.once("error", onSocketAbort);
    this._pendingSockets.add(socket);

    // 4. Validate endpoint path
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://localhost");
    } catch {
      releaseReservation();
      rejectUpgrade(socket, 400, "Bad Request", "Malformed request URL");
      return;
    }

    if (parsedUrl.pathname !== this.path) {
      releaseReservation();
      rejectUpgrade(socket, 404, "Not Found", "Endpoint not found");
      return;
    }

    // 5. Validate HTTP method
    if (req.method !== "GET") {
      releaseReservation();
      rejectUpgrade(
        socket,
        405,
        "Method Not Allowed",
        "WebSocket upgrade requires GET"
      );
      return;
    }

    // 6. Validate Upgrade header
    const upgradeHeader = req.headers["upgrade"];
    const isWebSocketUpgrade =
      typeof upgradeHeader === "string" &&
      upgradeHeader.toLowerCase().includes("websocket");

    if (!isWebSocketUpgrade) {
      releaseReservation();
      rejectUpgrade(
        socket,
        400,
        "Bad Request",
        "Missing or invalid Upgrade header"
      );
      return;
    }

    // 7. Strict Origin validation
    const originResult = validateOrigin(
      req.headers["origin"],
      this.allowedOrigins
    );
    if (!originResult.valid) {
      releaseReservation();
      rejectUpgrade(
        socket,
        403,
        "Forbidden",
        originResult.reason ?? "Origin forbidden"
      );
      return;
    }

    // 8. Better Auth session authentication
    const webHeaders = nodeHeadersToWebHeaders(req.headers);
    let sessionResult: {
      user: { id: string; [key: string]: unknown };
      session: { id: string; expiresAt?: Date; [key: string]: unknown };
    } | null = null;

    try {
      sessionResult = await this.auth.api.getSession({ headers: webHeaders });
    } catch (authErr) {
      releaseReservation();
      this.safeRecordDiagnostic(
        "AuthenticationInfrastructureFailure",
        authErr
      );
      rejectUpgrade(
        socket,
        500,
        "Internal Server Error",
        "Authentication service error"
      );
      return;
    }

    if (!sessionResult?.user?.id) {
      releaseReservation();
      rejectUpgrade(socket, 401, "Unauthorized", "Authentication required");
      return;
    }

    // 9. Finding A: Re-check shutdown and socket state immediately after async auth
    if (this._isShuttingDown) {
      releaseReservation();
      if (!socket.destroyed && socket.writable) {
        rejectUpgrade(
          socket,
          503,
          "Service Unavailable",
          "Server is shutting down"
        );
      }
      return;
    }

    if (socket.destroyed || !socket.writable) {
      releaseReservation();
      return;
    }

    // 10. Perform WebSocket handshake
    try {
      this.wss.handleUpgrade(
        req,
        socket,
        head,
        (ws: WebSocket) => {
          this.initializeConnection(
            ws,
            sessionResult!,
            webHeaders,
            releaseReservation
          );
        }
      );
    } catch (err) {
      releaseReservation();
      this.safeRecordDiagnostic("WebSocketUpgradeError", err);
      rejectUpgrade(
        socket,
        500,
        "Internal Server Error",
        "Upgrade handshake failed"
      );
    }
  }

  /**
   * Initializes per-connection components and sets up protocol message routing.
   */
  private initializeConnection(
    ws: WebSocket,
    sessionData: {
      user: { id: string; [key: string]: unknown };
      session: { id: string; expiresAt?: Date; [key: string]: unknown };
    },
    webHeaders: Headers,
    releaseReservation: () => void
  ): void {
    // Finding A: Final shutdown guard before creating components or registering
    if (this._isShuttingDown || ws.readyState !== WebSocket.OPEN) {
      releaseReservation();
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(CloseCode.GOING_AWAY, "Server shutting down");
      } else {
        try {
          ws.terminate();
        } catch {
          // Socket disposal errors safely ignored
        }
      }
      return;
    }

    const connectionId = `conn-${++this._connectionSeq}-${Date.now()}`;
    const userId = sessionData.user.id;

    let ctx: ConnectionContext | null = null;
    let isCleanedUp = false;

    // Idempotent teardown handler for all connection-owned resources
    const cleanup = (reason: string) => {
      if (isCleanedUp) return;
      isCleanedUp = true;
      if (ctx) {
        this.registry.unregister(connectionId, ctx);
      }
      sessionRevalidator.stop();
      heartbeat.stop();
      coordinator.teardown(reason);
    };

    // 1. ConnectionWriter (Stage 1)
    let lifecycle: ConnectionLifecycle | undefined;
    const writer = new ConnectionWriter({
      socket: ws as any,
      ...(this.limits.writer ? { limits: this.limits.writer } : {}),
      onDrain: () => {
        lifecycle?.handleWriterDrained();
      },
      onWriterFailure: (err) => {
        lifecycle?.terminateAbrupt(err);
      },
    });

    // 2. ConnectionLifecycle (Stage 2)
    lifecycle = new ConnectionLifecycle({
      id: connectionId,
      socket: ws as any,
      writer,
      onTerminal: (reason) => {
        cleanup(reason);
      },
      ...(this.limits.lifecycle ? { limits: this.limits.lifecycle } : {}),
      ...(this._onDiagnostic ? { onDiagnostic: this._onDiagnostic } : {}),
    });

    // 3. HeartbeatSupervisor (Stage 3)
    const heartbeat = new HeartbeatSupervisor({
      socket: ws as any,
      lifecycle,
      writer,
      ...(this.limits.heartbeat ? { limits: this.limits.heartbeat } : {}),
      ...(this._onDiagnostic ? { onDiagnostic: this._onDiagnostic } : {}),
    });

    // 4. SubscriptionCoordinator (Stage 4)
    const resolveWorkspaceId = async (
      projectId: string
    ): Promise<string | null> => {
      if (this.customResolveWorkspaceId) {
        return this.customResolveWorkspaceId(projectId, userId);
      }
      if (this.db) {
        try {
          const project = await ProjectService.getProject(this.db, {
            projectId,
            callerId: userId,
          });
          return project?.workspaceId ?? null;
        } catch (err) {
          this.safeRecordDiagnostic("ResolveWorkspaceIdError", err);
          return null;
        }
      }
      return null;
    };

    const coordinator = new SubscriptionCoordinator({
      connectionId,
      userId,
      writer,
      lifecycle,
      deliveryEngine: this.deliveryEngine,
      resolveWorkspaceId,
      ...(this.limits.subscription
        ? { limits: this.limits.subscription }
        : {}),
      ...(this._onDiagnostic ? { onDiagnostic: this._onDiagnostic } : {}),
    });

    // 5. SessionRevalidator (Stage 5)
    const sessionRevalidator = new SessionRevalidator({
      connectionId,
      lifecycle,
      intervalMs: this.limits.sessionRevalidationIntervalMs,
      revalidateSession: async () => {
        try {
          const res = await this.auth.api.getSession({ headers: webHeaders });
          if (!res?.user?.id || res.user.id !== userId) {
            return { valid: false };
          }
          return { valid: true };
        } catch (err) {
          return { valid: false, error: err };
        }
      },
      ...(this._onDiagnostic ? { onDiagnostic: this._onDiagnostic } : {}),
    });

    ctx = {
      id: connectionId,
      userId,
      socket: ws as any,
      writer,
      lifecycle,
      heartbeat,
      coordinator,
      sessionRevalidator,
      createdAt: Date.now(),
    };

    // Wire native socket events safely
    ws.on("close", () => {
      cleanup("Native socket closed");
    });

    ws.on("error", (err) => {
      this.safeRecordDiagnostic("NativeSocketError", err);
      cleanup("Native socket error");
    });

    ws.on("message", (raw: RawData, isBinary: boolean) => {
      if (ctx) {
        void this.handleClientMessage(ctx, raw, isBinary);
      }
    });

    // Check shutdown admission again immediately before registry insertion
    if (this._isShuttingDown) {
      releaseReservation();
      cleanup("Server shutting down");
      ws.close(CloseCode.GOING_AWAY, "Server shutting down");
      return;
    }

    // Register active connection
    const registered = this.registry.register(ctx);
    // Release the in-flight admission reservation; the connection is now accounted for in registry.size
    releaseReservation();

    if (!registered) {
      cleanup("Duplicate connection registration");
      ws.close(CloseCode.POLICY_VIOLATION, "Registration failed");
      return;
    }

    // If socket aborted or closed during initialization turns, clean up immediately
    if (
      this._isShuttingDown ||
      ws.readyState !== WebSocket.OPEN ||
      lifecycle.isTerminal
    ) {
      cleanup("Closed during initialization");
    }
  }

  /**
   * Dispatches and handles an inbound client protocol frame.
   * Catches all errors to guarantee no unhandled promise rejections.
   */
  private async handleClientMessage(
    ctx: ConnectionContext,
    raw: RawData,
    isBinary: boolean
  ): Promise<void> {
    if (ctx.lifecycle.isTerminal || ctx.lifecycle.isClosing) {
      return;
    }

    if (isBinary) {
      await ctx.writer
        .enqueue({
          type: "error",
          code: RealtimeErrorCode.INVALID_FRAME,
          message: "Binary WebSocket frames are not supported",
        })
        .catch((enqueueErr) => {
          if (enqueueErr instanceof BackpressureError) {
            this.safeRecordDiagnostic("ClientMessageBackpressure", enqueueErr);
            ctx.lifecycle.terminateAbrupt(enqueueErr);
          }
        });
      return;
    }

    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (Buffer.isBuffer(raw)) {
      text = raw.toString("utf8");
    } else if (Array.isArray(raw)) {
      text = Buffer.concat(raw).toString("utf8");
    } else {
      text = Buffer.from(raw).toString("utf8");
    }

    let frame: ClientFrame;
    try {
      frame = parseClientFrameJson(text);
    } catch (err) {
      if (err instanceof RealtimeProtocolError) {
        await ctx.writer
          .enqueue({
            type: "error",
            code: err.code,
            message: err.message,
            ...(err.details && typeof err.details === "object"
              ? { details: err.details as Record<string, unknown> }
              : {}),
          })
          .catch((enqueueErr) => {
            if (enqueueErr instanceof BackpressureError) {
              this.safeRecordDiagnostic(
                "ClientMessageBackpressure",
                enqueueErr
              );
              ctx.lifecycle.terminateAbrupt(enqueueErr);
            }
          });
      }
      return;
    }

    try {
      switch (frame.action) {
        case "subscribe": {
          await ctx.coordinator.subscribe(frame);
          break;
        }

        case "unsubscribe": {
          await ctx.coordinator.unsubscribe(frame);
          break;
        }

        case "ping": {
          await ctx.writer.enqueue({
            type: "pong",
            timestamp: frame.timestamp ?? Date.now(),
          });
          break;
        }
      }
    } catch (err) {
      // Finding B: Explicitly detect BackpressureError and immediately terminate connection abruptly
      if (err instanceof BackpressureError) {
        this.safeRecordDiagnostic("ClientMessageBackpressure", err);
        ctx.lifecycle.terminateAbrupt(err);
        return;
      }

      const code =
        err instanceof RealtimeProtocolError
          ? err.code
          : RealtimeErrorCode.INTERNAL_ERROR;
      const message =
        err instanceof RealtimeProtocolError
          ? err.message
          : "Internal processing error";
      const details =
        err instanceof RealtimeProtocolError &&
        err.details &&
        typeof err.details === "object"
          ? (err.details as Record<string, unknown>)
          : undefined;

      await ctx.writer
        .enqueue({
          type: "error",
          code,
          message,
          ...(details ? { details } : {}),
        })
        .catch((enqueueErr) => {
          if (enqueueErr instanceof BackpressureError) {
            this.safeRecordDiagnostic(
              "ClientMessageBackpressure",
              enqueueErr
            );
            ctx.lifecycle.terminateAbrupt(enqueueErr);
          }
        });
    }
  }

  /**
   * Bounded graceful shutdown of WebSocket gateway and all active connections.
   */
  public async shutdown(timeoutMs?: number): Promise<void> {
    if (this._isShuttingDown) return;
    this._isShuttingDown = true;

    const effectiveTimeoutMs = timeoutMs ?? this.limits.shutdownTimeoutMs;

    // 1. Close underlying WebSocketServer to reject any new connections
    this.wss.close();

    // 2. Finding A & C: Reject and release all in-flight pending admissions
    for (const pendingSocket of this._pendingSockets) {
      try {
        if (!pendingSocket.destroyed && pendingSocket.writable) {
          rejectUpgrade(
            pendingSocket,
            503,
            "Service Unavailable",
            "Server is shutting down"
          );
        } else if (!pendingSocket.destroyed) {
          pendingSocket.destroy();
        }
      } catch {
        // Safe disposal
      }
    }
    this._pendingSockets.clear();
    this._pendingReservations = 0;

    // 3. Snapshot currently registered connections
    const conns = this.registry.getAll();
    if (conns.length === 0) return;

    // 4. Initiate graceful close for all active connections
    for (const conn of conns) {
      try {
        conn.lifecycle.initiateGracefulClose(
          CloseCode.GOING_AWAY,
          "Server shutting down"
        );
      } catch (err) {
        this.safeRecordDiagnostic("ShutdownGracefulCloseError", err);
      }
    }

    // 5. Await bounded drain of active connections
    const pendingCloses = conns.map((conn) => {
      if (conn.lifecycle.isTerminal) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const onDone = () => resolve();
        conn.socket.on("close", onDone);
        const timer = setTimeout(onDone, effectiveTimeoutMs);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      });
    });

    await Promise.race([
      Promise.all(pendingCloses),
      new Promise<void>((resolve) => {
        const fallback = setTimeout(resolve, effectiveTimeoutMs);
        if (typeof fallback.unref === "function") {
          fallback.unref();
        }
      }),
    ]);

    // 6. Abruptly terminate any connections remaining after the deadline
    for (const conn of this.registry.getAll()) {
      try {
        conn.lifecycle.terminateAbrupt(
          new Error("Server shutdown deadline exceeded")
        );
      } catch (err) {
        this.safeRecordDiagnostic("ShutdownAbruptTerminationError", err);
      }
    }

    this.registry.clear();
  }

  private safeRecordDiagnostic(context: string, error: unknown): void {
    if (this._onDiagnostic) {
      try {
        this._onDiagnostic(context, error);
      } catch {
        // Diagnostic observers are safely isolated
      }
    }
  }
}
