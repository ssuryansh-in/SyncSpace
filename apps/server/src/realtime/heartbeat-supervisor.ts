import {
  HEARTBEAT_DEFAULTS,
  type HeartbeatLimits,
  type HeartbeatState,
  type HeartbeatSupervisorOptions,
  type HeartbeatWebSocket,
} from "./types.js";
import { type ConnectionLifecycle } from "./connection-lifecycle.js";
import { type ConnectionWriter } from "./connection-writer.js";

// ============================================================================
// HeartbeatSupervisor Implementation
// ============================================================================

export class HeartbeatSupervisor {
  public readonly socket: HeartbeatWebSocket;
  public readonly lifecycle: ConnectionLifecycle;
  public readonly writer?: ConnectionWriter | undefined;
  public readonly limits: Required<HeartbeatLimits>;

  private _state: HeartbeatState = "IDLE";
  private _heartbeatTimer: NodeJS.Timeout | null = null;
  private _pongTimeoutTimer: NodeJS.Timeout | null = null;
  private _lastPingAt: number | null = null;
  private _lastPongAt: number | null = null;
  private _heartbeatSeq = 0;
  private _outstandingPayload: Buffer | null = null;
  private _isStopped = false;

  // Socket listener callbacks
  private readonly _onSocketPong: (data: Buffer) => void;
  private readonly _onSocketClose: () => void;
  private readonly _onSocketError: (err: Error) => void;
  private _listenersAttached = false;

  // Lifecycle observer subscription
  private _unsubscribeLifecycle: (() => void) | null = null;

  // Observer
  private readonly _onDiagnostic?:
    | ((context: string, error: unknown) => void)
    | undefined;

  constructor(options: HeartbeatSupervisorOptions) {
    this.socket = options.socket;
    this.lifecycle = options.lifecycle;
    this.writer = options.writer;
    this._onDiagnostic = options.onDiagnostic;

    this.limits = {
      heartbeatIntervalMs:
        options.limits?.heartbeatIntervalMs ??
        HEARTBEAT_DEFAULTS.HEARTBEAT_INTERVAL_MS,
      pongTimeoutMs:
        options.limits?.pongTimeoutMs ?? HEARTBEAT_DEFAULTS.PONG_TIMEOUT_MS,
    };

    this._onSocketPong = (data: Buffer) => {
      this.recordPong(data);
    };

    this._onSocketClose = () => {
      this.stop();
    };

    this._onSocketError = () => {
      this.stop();
    };

    // Construction against an already closing or terminal connection produces a consistent stopped state
    if (this.lifecycle.isTerminal || this.lifecycle.isClosing) {
      this._state = "STOPPED";
      this._isStopped = true;
      return;
    }

    if (options.autoStart !== false) {
      this.start();
    }
  }

  // --------------------------------------------------------------------------
  // Observable State & Getters
  // --------------------------------------------------------------------------

  get state(): HeartbeatState {
    return this._state;
  }

  get isAwaitingPong(): boolean {
    return this._state === "AWAITING_PONG";
  }

  get isStopped(): boolean {
    return this._isStopped;
  }

  get lastPingAt(): number | null {
    return this._lastPingAt;
  }

  get lastPongAt(): number | null {
    return this._lastPongAt;
  }

  get outstandingPayload(): Buffer | null {
    return this._outstandingPayload;
  }

  get hasActiveHeartbeatTimer(): boolean {
    return this._heartbeatTimer !== null;
  }

  get hasActivePongTimeoutTimer(): boolean {
    return this._pongTimeoutTimer !== null;
  }

  // --------------------------------------------------------------------------
  // Listener & Observer Management
  // --------------------------------------------------------------------------

  private attachSocketListeners(): void {
    if (this._listenersAttached) return;
    try {
      this.socket.on("pong", this._onSocketPong);
      this.socket.on("close", this._onSocketClose);
      this.socket.on("error", this._onSocketError);
      this._listenersAttached = true;
    } catch (err) {
      this.safeRecordDiagnostic("AttachHeartbeatListeners", err);
    }
  }

  private detachSocketListeners(): void {
    if (!this._listenersAttached) return;
    try {
      this.socket.removeListener("pong", this._onSocketPong);
      this.socket.removeListener("close", this._onSocketClose);
      this.socket.removeListener("error", this._onSocketError);
    } catch (err) {
      this.safeRecordDiagnostic("DetachHeartbeatListeners", err);
    } finally {
      this._listenersAttached = false;
    }
  }

  private attachLifecycleObserver(): void {
    if (this._unsubscribeLifecycle) return;
    try {
      this._unsubscribeLifecycle = this.lifecycle.onTeardown(() => {
        this.stop();
      });
    } catch (err) {
      this.safeRecordDiagnostic("AttachLifecycleObserver", err);
    }
  }

  private detachLifecycleObserver(): void {
    if (!this._unsubscribeLifecycle) return;
    try {
      this._unsubscribeLifecycle();
    } catch (err) {
      this.safeRecordDiagnostic("DetachLifecycleObserver", err);
    } finally {
      this._unsubscribeLifecycle = null;
    }
  }

  // --------------------------------------------------------------------------
  // Start / Stop Lifecycle
  // --------------------------------------------------------------------------

  /**
   * Starts heartbeat monitoring.
   * STOPPED is strictly terminal; once stopped, start() cannot revive supervision.
   * Repeated start() calls while running are idempotent.
   */
  public start(): void {
    if (this._isStopped || this._state === "STOPPED") {
      return; // STOPPED is terminal! Revocation/revival prohibited
    }

    if (this.lifecycle.isTerminal || this.lifecycle.isClosing) {
      this.stop();
      return;
    }

    // Idempotency: if already running, do nothing
    if (this._heartbeatTimer !== null || this._state === "AWAITING_PONG") {
      return;
    }

    this.attachSocketListeners();
    this.attachLifecycleObserver();

    this._state = "IDLE";
    this.scheduleNextHeartbeat();
  }

  /**
   * Idempotently and monotonically stops heartbeat supervision, cancelling all active timers,
   * detaching socket listeners, and unsubscribing from lifecycle events.
   * Once STOPPED, the supervisor cannot be revived.
   */
  public stop(): void {
    if (this._isStopped) return;
    this._isStopped = true;
    this._state = "STOPPED";
    this._outstandingPayload = null;

    this.clearTimers();
    this.detachSocketListeners();
    this.detachLifecycleObserver();
  }

  private clearTimers(): void {
    if (this._heartbeatTimer) {
      clearTimeout(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._pongTimeoutTimer) {
      clearTimeout(this._pongTimeoutTimer);
      this._pongTimeoutTimer = null;
    }
  }

  // --------------------------------------------------------------------------
  // Ping Dispatch & Scheduling
  // --------------------------------------------------------------------------

  private scheduleNextHeartbeat(): void {
    if (this._isStopped || !this.lifecycle.isOpen) {
      this.stop();
      return;
    }

    if (this._heartbeatTimer) {
      clearTimeout(this._heartbeatTimer);
    }

    const seq = ++this._heartbeatSeq;
    this._heartbeatTimer = setTimeout(() => {
      this._heartbeatTimer = null;
      if (this._isStopped || this._heartbeatSeq !== seq) {
        return;
      }
      if (!this.lifecycle.isOpen) {
        this.stop();
        return;
      }
      this.dispatchPing(seq);
    }, this.limits.heartbeatIntervalMs);
  }

  private dispatchPing(seq: number): void {
    if (this._isStopped || !this.lifecycle.isOpen) {
      this.stop();
      return;
    }

    this._state = "AWAITING_PONG";
    this._lastPingAt = Date.now();

    // 8-byte big-endian sequence correlation payload
    const payload = Buffer.alloc(8);
    payload.writeBigUInt64BE(BigInt(seq), 0);
    this._outstandingPayload = payload;

    // Arm pong watchdog timeout
    this._pongTimeoutTimer = setTimeout(() => {
      this._pongTimeoutTimer = null;
      this.handlePongTimeout(seq);
    }, this.limits.pongTimeoutMs);

    try {
      this.socket.ping(payload, false, (err?: Error) => {
        // Ping send callback only confirms local transmission buffer submission;
        // it does NOT confirm peer receipt or peer liveness!
        if (this._isStopped || this._heartbeatSeq !== seq) {
          return; // Stale or cancelled callback
        }

        if (err) {
          this.handlePingError(err);
        }
      });
    } catch (err) {
      // Synchronous throw during ping dispatch
      const errorObj = err instanceof Error ? err : new Error(String(err));
      this.handlePingError(errorObj);
    }
  }

  // --------------------------------------------------------------------------
  // Pong Processing & Liveness Confirmation
  // --------------------------------------------------------------------------

  /**
   * Records receipt of a valid pong from the peer.
   * Advances liveness, clears watchdog, and schedules the next heartbeat ping
   * ONLY if data exactly matches the outstanding heartbeat payload.
   */
  public recordPong(data?: Buffer): void {
    if (
      this._isStopped ||
      this._state !== "AWAITING_PONG" ||
      !this.lifecycle.isOpen
    ) {
      // Safely drop late, duplicate, or unsolicited pongs
      return;
    }

    // Verify correlation payload
    if (
      !this._outstandingPayload ||
      !data ||
      !Buffer.isBuffer(data) ||
      data.length !== this._outstandingPayload.length ||
      !data.equals(this._outstandingPayload)
    ) {
      // Mismatched, malformed, stale, or unsolicited pong!
      return;
    }

    // Clear pong timeout
    if (this._pongTimeoutTimer) {
      clearTimeout(this._pongTimeoutTimer);
      this._pongTimeoutTimer = null;
    }

    this._outstandingPayload = null;
    this._lastPongAt = Date.now();
    this._state = "IDLE";

    // Schedule next regular ping
    this.scheduleNextHeartbeat();
  }

  /**
   * Handles an application-level ping frame from a client (e.g. browser client),
   * replying with an application-level pong frame.
   * NOTE: This does NOT acknowledge or clear RFC 6455 transport heartbeats;
   * transport liveness and application ping/pong are strictly separated.
   */
  public async handleClientPing(timestamp?: number): Promise<void> {
    if (this.writer && this.lifecycle.isOpen && !this._isStopped) {
      try {
        await this.writer.enqueue({
          type: "pong",
          timestamp: timestamp ?? Date.now(),
        });
      } catch (err) {
        this.safeRecordDiagnostic("EnqueueAppPong", err);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Failure Handling
  // --------------------------------------------------------------------------

  private handlePongTimeout(seq: number): void {
    if (
      this._isStopped ||
      this._heartbeatSeq !== seq ||
      this._state !== "AWAITING_PONG" ||
      !this.lifecycle.isOpen
    ) {
      return;
    }

    this.stop();

    const timeoutError = new Error(
      `Heartbeat pong timeout after ${this.limits.pongTimeoutMs}ms`
    );
    this.safeRecordDiagnostic("PongTimeout", timeoutError);

    // Escalate to Stage 2 lifecycle termination
    this.lifecycle.terminateAbrupt(timeoutError);
  }

  private handlePingError(err: Error): void {
    if (this._isStopped) return;
    this.stop();

    this.safeRecordDiagnostic("PingError", err);

    // Escalate to Stage 2 lifecycle termination
    this.lifecycle.terminateAbrupt(err);
  }

  // --------------------------------------------------------------------------
  // Diagnostic Isolation
  // --------------------------------------------------------------------------

  private safeRecordDiagnostic(context: string, error: unknown): void {
    if (this._onDiagnostic) {
      try {
        this._onDiagnostic(context, error);
      } catch {
        // Observer errors are safely absorbed
      }
    }
  }
}

// Minimal SessionSupervisor alias conforming to Section 4
export type SessionSupervisor = HeartbeatSupervisor;
export const SessionSupervisor = HeartbeatSupervisor;
