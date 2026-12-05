import {
  CloseCode,
  type CloseInitiator,
  type ConnectionLifecycleLimits,
  type ConnectionLifecycleOptions,
  type ConnectionLifecycleState,
  LIFECYCLE_DEFAULTS,
  type LifecycleWebSocket,
  type ServerFrame,
  type TerminationState,
  truncateCloseReason,
} from "./types.js";
import { type ConnectionWriter } from "./connection-writer.js";
import { BackpressureError } from "./errors.js";

// ============================================================================
// ConnectionLifecycle Implementation
// ============================================================================

export class ConnectionLifecycle {
  public readonly id: string;
  public readonly socket: LifecycleWebSocket;
  public readonly writer: ConnectionWriter;
  public readonly limits: Required<ConnectionLifecycleLimits>;

  private _state: ConnectionLifecycleState = "OPEN";
  private _closeInitiator: CloseInitiator | null = null;
  private _closeCode: number | null = null;
  private _closeReason: string | null = null;

  // Active Timers
  private _drainTimer: NodeJS.Timeout | null = null;
  private _closeHandshakeTimer: NodeJS.Timeout | null = null;

  // Native Termination Supervision State
  public readonly terminationState: TerminationState = {
    terminationInProgress: false,
    terminationAttemptCount: 0,
    terminationCallReturned: false,
    terminationCallThrew: false,
    terminationFailure: null,
    terminationRetryTimer: null,
    nativeCloseObserved: false,
  };

  // Socket Event Handlers & Attachment State
  private readonly _onSocketClose: (code: number, reason: Buffer) => void;
  private readonly _onSocketError: (err: Error) => void;
  private _socketListenersAttached = false;

  // Teardown / Lifecycle State Observers
  private readonly _teardownListeners = new Set<(reason?: string) => void>();

  // Observers
  private readonly _onTerminal?: ((reason: string) => void) | undefined;
  private readonly _onDiagnostic?:
    | ((context: string, error: unknown) => void)
    | undefined;

  constructor(options: ConnectionLifecycleOptions) {
    this.id = options.id ?? `conn-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    this.socket = options.socket;
    this.writer = options.writer;
    this._onTerminal = options.onTerminal;
    this._onDiagnostic = options.onDiagnostic;

    this.limits = {
      drainTimeoutMs:
        options.limits?.drainTimeoutMs ?? LIFECYCLE_DEFAULTS.DRAIN_TIMEOUT_MS,
      closeHandshakeTimeoutMs:
        options.limits?.closeHandshakeTimeoutMs ??
        LIFECYCLE_DEFAULTS.CLOSE_HANDSHAKE_TIMEOUT_MS,
      maxTerminationAttempts:
        options.limits?.maxTerminationAttempts ??
        LIFECYCLE_DEFAULTS.MAX_TERMINATION_ATTEMPTS,
      terminationRetryIntervalMs:
        options.limits?.terminationRetryIntervalMs ??
        LIFECYCLE_DEFAULTS.TERMINATION_RETRY_INTERVAL_MS,
    };

    this._onSocketClose = (code: number, reason: Buffer) => {
      this.handleNativeSocketClose(code, reason);
    };

    this._onSocketError = (err: Error) => {
      this.handleNativeSocketError(err);
    };

    this.attachSocketListeners();
  }

  // --------------------------------------------------------------------------
  // Observable State & Invariant Getters
  // --------------------------------------------------------------------------

  get state(): ConnectionLifecycleState {
    return this._state;
  }

  get isOpen(): boolean {
    return this._state === "OPEN";
  }

  get isClosing(): boolean {
    return this._state === "CLOSING";
  }

  get isTerminal(): boolean {
    return this._state === "TERMINAL";
  }

  get closeInitiator(): CloseInitiator | null {
    return this._closeInitiator;
  }

  get closeCode(): number | null {
    return this._closeCode;
  }

  get closeReason(): string | null {
    return this._closeReason;
  }

  get hasActiveDrainTimer(): boolean {
    return this._drainTimer !== null;
  }

  get hasActiveCloseHandshakeTimer(): boolean {
    return this._closeHandshakeTimer !== null;
  }

  get hasActiveTerminationRetryTimer(): boolean {
    return this.terminationState.terminationRetryTimer !== null;
  }

  // --------------------------------------------------------------------------
  // Socket Event Listener Management
  // --------------------------------------------------------------------------

  private attachSocketListeners(): void {
    if (this._socketListenersAttached) return;
    try {
      this.socket.on("close", this._onSocketClose);
      this.socket.on("error", this._onSocketError);
      this._socketListenersAttached = true;
    } catch (err) {
      this.safeRecordDiagnostic("AttachSocketListeners", err);
    }
  }

  private detachSocketListeners(): void {
    if (!this._socketListenersAttached) return;
    try {
      this.socket.removeListener("close", this._onSocketClose);
      this.socket.removeListener("error", this._onSocketError);
    } catch (err) {
      this.safeRecordDiagnostic("DetachSocketListeners", err);
    } finally {
      this._socketListenersAttached = false;
    }
  }

  // --------------------------------------------------------------------------
  // Application Write Gate
  // --------------------------------------------------------------------------

  /**
   * Enqueues an application frame strictly while the connection is OPEN.
   * If CLOSING or TERMINAL, rejects immediately with BackpressureError.
   */
  public enqueue(frame: ServerFrame): Promise<void> {
    if (this._state !== "OPEN") {
      return Promise.reject(
        new BackpressureError(
          `Connection is not open for new writes (state: ${this._state}, closeInitiator: ${this._closeInitiator ?? "none"})`
        )
      );
    }
    return this.writer.enqueue(frame);
  }

  // --------------------------------------------------------------------------
  // Close Semantics: Path A (Graceful Server-Initiated Close)
  // --------------------------------------------------------------------------

  /**
   * Initiates a graceful server close:
   * 1. Rejects any new application writes immediately.
   * 2. Allows already admitted writes to drain up to drainTimeoutMs.
   * 3. When drained or deadline expires, sends WebSocket close frame.
   * 4. Arms close handshake timeout; escalates to terminate if client does not close.
   */
  public initiateGracefulClose(
    code: number = CloseCode.GOING_AWAY,
    reason = "Server graceful close"
  ): void {
    if (this._state === "TERMINAL" || this._state === "CLOSING") {
      return; // Monotonic & idempotent
    }

    this._state = "CLOSING";
    this._closeInitiator = "SERVER_GRACEFUL";
    this._closeCode = code;
    this._closeReason = truncateCloseReason(reason);
    this.notifyTeardown(reason);

    // If writer queue is already empty and no write in flight, proceed to close frame
    if (this.isWriterDrained()) {
      this.dispatchCloseFrameAndArmHandshake(code, reason);
      return;
    }

    // Arm bounded drain deadline timer
    this._drainTimer = setTimeout(() => {
      this._drainTimer = null;
      // Deadline expired! Purge any unsent queued writes and proceed
      this.writer.close("Graceful close drain deadline expired");
      this.dispatchCloseFrameAndArmHandshake(code, reason);
    }, this.limits.drainTimeoutMs);
  }

  /**
   * Called when writer completes operations. If closing and writer is now drained,
   * proceeds immediately to close frame dispatch without waiting out drain deadline.
   */
  public handleWriterDrained(): void {
    if (this._state !== "CLOSING") return;
    if (this._drainTimer) {
      clearTimeout(this._drainTimer);
      this._drainTimer = null;
    }
    const code = this._closeCode ?? CloseCode.GOING_AWAY;
    const reason = this._closeReason ?? "Server graceful close";
    this.dispatchCloseFrameAndArmHandshake(code, reason);
  }

  private isWriterDrained(): boolean {
    return this.writer.queueLength === 0 && this.writer.inFlightOperation === null;
  }

  private dispatchCloseFrameAndArmHandshake(code: number, reason: string): void {
    if (this._state === "TERMINAL") return;

    const truncated = truncateCloseReason(reason);
    try {
      this.socket.close(code, truncated);
    } catch (err) {
      this.safeRecordDiagnostic("SocketClose", err);
    }

    // Arm close handshake timeout: escalate to terminate if native close does not fire
    if (!this._closeHandshakeTimer) {
      this._closeHandshakeTimer = setTimeout(() => {
        this._closeHandshakeTimer = null;
        this.executePhysicalTermination("Close handshake timed out");
      }, this.limits.closeHandshakeTimeoutMs);
    }
  }

  // --------------------------------------------------------------------------
  // Close Semantics: Path B (Peer-Initiated Close)
  // --------------------------------------------------------------------------

  /**
   * Handles peer-initiated close (peer close frame observed or socket close event):
   * 1. Stops admission immediately.
   * 2. Purges remaining application writes without draining.
   * 3. Transitions to terminal and cleans up idempotently.
   * 4. Does NOT terminate prematurely if completing a valid peer close handshake.
   */
  public handlePeerClose(code: number, reason: Buffer | string): void {
    if (this._state === "TERMINAL") {
      return;
    }

    this._closeInitiator = this._closeInitiator ?? "PEER";
    this._closeCode = code;
    this._closeReason =
      typeof reason === "string" ? reason : reason.toString("utf8");

    // Purge pending writes without draining
    this.writer.close("Peer closed connection");

    this.markTerminal("Peer closed connection");
  }

  // --------------------------------------------------------------------------
  // Close Semantics: Path C (Security-Terminal & Abrupt Closure)
  // --------------------------------------------------------------------------

  /**
   * Handles security-terminal close (e.g. 4401 Session Revoked, 4403 Auth Timeout):
   * 1. Stops admission immediately.
   * 2. Purges pending writes immediately (zero data leaked).
   * 3. Sends security close frame.
   * 4. Arms close handshake deadline; escalates to termination if client doesn't close.
   */
  public terminateSecurity(
    code: number = CloseCode.SESSION_REVOKED,
    reason = "Security session terminated"
  ): void {
    if (this._state === "TERMINAL" || this._state === "CLOSING") {
      return;
    }

    this._state = "CLOSING";
    this._closeInitiator = "SECURITY_TERMINAL";
    this._closeCode = code;
    this._closeReason = truncateCloseReason(reason);
    this.notifyTeardown(reason);

    // Immediate purge of all queued writes (no application messages leaked)
    this.writer.fail(new Error(reason));

    // Dispatch security close frame
    const truncated = truncateCloseReason(reason);
    try {
      this.socket.close(code, truncated);
    } catch (err) {
      this.safeRecordDiagnostic("SecuritySocketClose", err);
    }

    // Arm close handshake deadline
    if (!this._closeHandshakeTimer) {
      this._closeHandshakeTimer = setTimeout(() => {
        this._closeHandshakeTimer = null;
        this.executePhysicalTermination("Security close handshake timed out");
        this.markTerminal("Security close handshake timed out");
      }, this.limits.closeHandshakeTimeoutMs);
    }
  }

  /**
   * Handles abrupt socket errors, heartbeat timeouts, or write timeouts:
   * 1. Stops admission immediately.
   * 2. Purges pending writes immediately.
   * 3. Escalates directly to physical socket termination.
   */
  public terminateAbrupt(error: Error): void {
    if (this._state === "TERMINAL") {
      return;
    }

    this._closeInitiator = "ABRUPT_FAILURE";
    this._closeReason = error.message;

    // Fail writer
    this.writer.fail(error);

    // Direct physical termination
    this.executePhysicalTermination(error.message);

    this.markTerminal(error.message);
  }

  // --------------------------------------------------------------------------
  // Native Termination Supervision & Bounded Retries
  // --------------------------------------------------------------------------

  /**
   * Supervises physical socket termination:
   * 1. Idempotent: does nothing if nativeCloseObserved is already true.
   * 2. Reentrancy guard prevents concurrent overlapping terminate() calls.
   * 3. Catches and records thrown exceptions without crashing.
   * 4. Schedules bounded exponential backoff retries if terminate threw and close not observed.
   */
  public executePhysicalTermination(reason: string): void {
    // If native closure was already observed, NEVER call terminate again!
    if (this.terminationState.nativeCloseObserved) {
      return;
    }

    // Prevent concurrent overlapping calls
    if (this.terminationState.terminationInProgress) {
      return;
    }

    this.terminationState.terminationInProgress = true;
    this.terminationState.terminationAttemptCount++;

    try {
      this.socket.terminate();
      this.terminationState.terminationCallReturned = true;
      this.terminationState.terminationCallThrew = false;
    } catch (err) {
      this.terminationState.terminationCallThrew = true;
      this.terminationState.terminationFailure =
        err instanceof Error ? err : new Error(String(err));
      this.safeRecordDiagnostic("SocketTerminate", err);
    } finally {
      this.terminationState.terminationInProgress = false;
    }

    // If socket.terminate() threw and native close has not been observed, schedule bounded retry
    if (
      this.terminationState.terminationCallThrew &&
      !this.terminationState.nativeCloseObserved &&
      this.terminationState.terminationAttemptCount <
        this.limits.maxTerminationAttempts
    ) {
      if (!this.terminationState.terminationRetryTimer) {
        const delay =
          this.limits.terminationRetryIntervalMs *
          Math.pow(2, this.terminationState.terminationAttemptCount - 1);
        this.terminationState.terminationRetryTimer = setTimeout(() => {
          this.terminationState.terminationRetryTimer = null;
          this.executePhysicalTermination(reason);
        }, delay);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Native Socket Event Callbacks
  // --------------------------------------------------------------------------

  private handleNativeSocketClose(code: number, reasonBuf: Buffer): void {
    this.terminationState.nativeCloseObserved = true;

    // Cancel any pending termination retry timer
    if (this.terminationState.terminationRetryTimer) {
      clearTimeout(this.terminationState.terminationRetryTimer);
      this.terminationState.terminationRetryTimer = null;
    }

    // Cancel close handshake timer
    if (this._closeHandshakeTimer) {
      clearTimeout(this._closeHandshakeTimer);
      this._closeHandshakeTimer = null;
    }

    // Cancel drain timer
    if (this._drainTimer) {
      clearTimeout(this._drainTimer);
      this._drainTimer = null;
    }

    if (this._state === "OPEN") {
      this.handlePeerClose(code, reasonBuf);
    } else {
      this.markTerminal(`Native socket closed: ${code}`);
    }
  }

  private handleNativeSocketError(err: Error): void {
    this.safeRecordDiagnostic("NativeSocketError", err);
    this.terminateAbrupt(err);
  }

  // --------------------------------------------------------------------------
  // Terminal Transition & Cleanup
  // --------------------------------------------------------------------------

  /**
   * Monotonically and idempotently marks the connection as TERMINAL:
   * 1. Synchronously disarms all timers.
   * 2. Purges writer queue if not empty.
   * 3. Detaches socket event listeners.
   * 4. Notifies terminal observer exactly once.
   */
  public markTerminal(reason: string): void {
    if (this._state === "TERMINAL") {
      return;
    }

    this._state = "TERMINAL";
    if (!this._closeReason) {
      this._closeReason = reason;
    }
    this.notifyTeardown(reason);

    // 1. Synchronously disarm all timers
    if (this._drainTimer) {
      clearTimeout(this._drainTimer);
      this._drainTimer = null;
    }
    if (this._closeHandshakeTimer) {
      clearTimeout(this._closeHandshakeTimer);
      this._closeHandshakeTimer = null;
    }
    if (this.terminationState.terminationRetryTimer) {
      clearTimeout(this.terminationState.terminationRetryTimer);
      this.terminationState.terminationRetryTimer = null;
    }

    // 2. Ensure writer is closed and queued writes rejected
    try {
      this.writer.close(reason);
    } catch (err) {
      this.safeRecordDiagnostic("WriterClose", err);
    }

    // 3. Detach native socket listeners
    this.detachSocketListeners();

    // 4. Notify observer
    if (this._onTerminal) {
      try {
        this._onTerminal(reason);
      } catch (err) {
        this.safeRecordDiagnostic("OnTerminalCallback", err);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Pure Derived Invariant Predicate
  // --------------------------------------------------------------------------

  /**
   * Pure derived predicate inspecting whether all cleanup responsibilities
   * have completed to 100% satisfaction without relying on a mutable boolean flag.
   */
  public isCleanupCompleted(): boolean {
    return (
      // 1. Lifecycle marked terminal
      this._state === "TERMINAL" &&
      // 2. All timers disarmed
      this._drainTimer === null &&
      this._closeHandshakeTimer === null &&
      this.terminationState.terminationRetryTimer === null &&
      // 3. Write queue completely drained
      this.writer.queueLength === 0 &&
      // 4. In-flight write cleared
      this.writer.inFlightOperation === null &&
      // 5. Connection pending bytes zeroed
      this.writer.connectionPendingBytes === 0 &&
      // 6. Socket listeners detached
      !this._socketListenersAttached &&
      // 7. Native close observed, or termination attempted, or socket closed
      (this.terminationState.nativeCloseObserved ||
        this.terminationState.terminationAttemptCount > 0 ||
        this.socket.readyState === 3 /* CLOSED */)
    );
  }

  // --------------------------------------------------------------------------
  // Teardown Observer Registration
  // --------------------------------------------------------------------------

  /**
   * Registers a teardown observer called synchronously when the lifecycle
   * transitions from OPEN to CLOSING or TERMINAL.
   * If already CLOSING or TERMINAL, the observer is invoked immediately.
   * Returns an idempotent unsubscribe function.
   */
  public onTeardown(observer: (reason?: string) => void): () => void {
    if (this._state !== "OPEN") {
      try {
        observer(this._closeReason ?? "Connection not open");
      } catch (err) {
        this.safeRecordDiagnostic("OnTeardownCallback", err);
      }
      return () => {};
    }

    this._teardownListeners.add(observer);
    return () => {
      this._teardownListeners.delete(observer);
    };
  }

  private notifyTeardown(reason?: string): void {
    if (this._teardownListeners.size === 0) return;
    const listeners = Array.from(this._teardownListeners);
    this._teardownListeners.clear();
    for (const listener of listeners) {
      try {
        listener(reason);
      } catch (err) {
        this.safeRecordDiagnostic("OnTeardownCallback", err);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Connection Shutdown Support
  // --------------------------------------------------------------------------

  /**
   * Initiates graceful shutdown and returns a Promise that resolves when
   * the connection has completed terminal teardown.
   */
  public async shutdown(
    code: number = CloseCode.GOING_AWAY,
    reason = "Server shutting down"
  ): Promise<void> {
    if (this._state === "TERMINAL") {
      return;
    }

    return new Promise<void>((resolve) => {
      if (this._state === "TERMINAL") {
        resolve();
        return;
      }

      const pollInterval = setInterval(() => {
        if (this._state === "TERMINAL") {
          clearInterval(pollInterval);
          resolve();
        }
      }, 10);

      if (this._state === "OPEN") {
        this.initiateGracefulClose(code, reason);
      }
    });
  }

  // --------------------------------------------------------------------------
  // Diagnostic Isolation
  // --------------------------------------------------------------------------

  private safeRecordDiagnostic(context: string, error: unknown): void {
    if (this._onDiagnostic) {
      try {
        this._onDiagnostic(context, error);
      } catch {
        // Diagnostic observer errors are safely absorbed; NEVER interrupt teardown!
      }
    }
  }
}
