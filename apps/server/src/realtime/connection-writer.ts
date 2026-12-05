import {
  type AggregateAccountingTracker,
  type ApplicationFrameOperation,
  type ConnectionWriterLimits,
  type MinimalWebSocket,
  type ServerFrame,
  WRITER_LIMITS,
} from "./types.js";
import {
  AccountingInvariantError,
  BackpressureError,
} from "./errors.js";

// ============================================================================
// Shared Aggregate Accounting Tracker
// ============================================================================

export class InMemoryAggregateTracker implements AggregateAccountingTracker {
  private _currentBytes = 0;
  public readonly maxBytes: number;

  constructor(maxBytes: number = WRITER_LIMITS.MAX_AGGREGATE_PENDING_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new AccountingInvariantError(
        `Invalid maxBytes for aggregate tracker: ${maxBytes}`
      );
    }
    this.maxBytes = maxBytes;
  }

  get currentBytes(): number {
    return this._currentBytes;
  }

  canAdmit(bytes: number): boolean {
    if (bytes < 0 || !Number.isSafeInteger(bytes)) return false;
    return this._currentBytes + bytes <= this.maxBytes;
  }

  allocate(bytes: number): void {
    if (bytes < 0 || !Number.isSafeInteger(bytes)) {
      throw new AccountingInvariantError(`Invalid byte count to allocate: ${bytes}`);
    }
    if (this._currentBytes + bytes > this.maxBytes) {
      throw new AccountingInvariantError(
        `Aggregate pending byte limit exceeded: ${this._currentBytes} + ${bytes} > ${this.maxBytes}`
      );
    }
    this._currentBytes += bytes;
  }

  release(bytes: number): void {
    if (bytes < 0 || !Number.isSafeInteger(bytes)) {
      throw new AccountingInvariantError(`Invalid byte count to release: ${bytes}`);
    }
    if (this._currentBytes - bytes < 0) {
      throw new AccountingInvariantError(
        `Aggregate pending byte underflow: current=${this._currentBytes}, releasing=${bytes}`
      );
    }
    this._currentBytes -= bytes;
  }
}

// ============================================================================
// Connection Writer Configuration & Interfaces
// ============================================================================

export interface ConnectionWriterOptions {
  readonly socket: MinimalWebSocket;
  readonly aggregateTracker?: AggregateAccountingTracker | undefined;
  readonly limits?: ConnectionWriterLimits | undefined;
  readonly onWriterFailure?: ((error: Error) => void) | undefined;
  readonly onDrain?: (() => void) | undefined;
}

// ============================================================================
// ConnectionWriter Implementation
// ============================================================================

export class ConnectionWriter {
  public readonly socket: MinimalWebSocket;
  public readonly aggregateTracker: AggregateAccountingTracker;
  public readonly limits: Required<ConnectionWriterLimits>;
  private readonly onWriterFailure?: ((error: Error) => void) | undefined;
  private readonly onDrain?: (() => void) | undefined;

  private readonly writeQueue: ApplicationFrameOperation[] = [];
  private _inFlightOperation: ApplicationFrameOperation | null = null;

  private _queuedBytes = 0;
  private _inFlightBytes = 0;

  private _isPumping = false;
  private _pumpRequested = false;
  private _yieldScheduled = false;
  private _backpressureTimer: ReturnType<typeof setTimeout> | null = null;

  private _isClosed = false;
  private _isFailed = false;
  private _failureReason: Error | null = null;
  private _opSequence = 0;

  constructor(options: ConnectionWriterOptions) {
    this.socket = options.socket;
    this.aggregateTracker =
      options.aggregateTracker ?? new InMemoryAggregateTracker();
    this.onWriterFailure = options.onWriterFailure;
    this.onDrain = options.onDrain;

    this.limits = {
      maxConnectionOperations:
        options.limits?.maxConnectionOperations ??
        WRITER_LIMITS.MAX_CONNECTION_OPERATIONS,
      maxConnectionPendingBytes:
        options.limits?.maxConnectionPendingBytes ??
        WRITER_LIMITS.MAX_CONNECTION_PENDING_BYTES,
      physicalBacklogLimit:
        options.limits?.physicalBacklogLimit ??
        WRITER_LIMITS.PHYSICAL_BACKLOG_LIMIT,
      dispatchBudget:
        options.limits?.dispatchBudget ?? WRITER_LIMITS.DISPATCH_BUDGET,
      backpressureCheckIntervalMs:
        options.limits?.backpressureCheckIntervalMs ??
        WRITER_LIMITS.BACKPRESSURE_CHECK_INTERVAL_MS,
      writeTimeoutMs:
        options.limits?.writeTimeoutMs ?? WRITER_LIMITS.WRITE_TIMEOUT_MS,
    };
  }

  // --------------------------------------------------------------------------
  // Observable Properties & Invariant Getters
  // --------------------------------------------------------------------------

  get queuedBytes(): number {
    return this._queuedBytes;
  }

  get inFlightBytes(): number {
    return this._inFlightBytes;
  }

  get connectionPendingBytes(): number {
    return this._queuedBytes + this._inFlightBytes;
  }

  get operationCount(): number {
    return this.writeQueue.length + (this._inFlightOperation !== null ? 1 : 0);
  }

  get queueLength(): number {
    return this.writeQueue.length;
  }

  get inFlightOperation(): ApplicationFrameOperation | null {
    return this._inFlightOperation;
  }

  get isClosed(): boolean {
    return this._isClosed;
  }

  get isFailed(): boolean {
    return this._isFailed;
  }

  get failureReason(): Error | null {
    return this._failureReason;
  }

  get isPumping(): boolean {
    return this._isPumping;
  }

  get hasActiveBackpressureTimer(): boolean {
    return this._backpressureTimer !== null;
  }

  // --------------------------------------------------------------------------
  // Admission
  // --------------------------------------------------------------------------

  /**
   * Pre-validates whether an operation of the given byte length can be admitted.
   * Throws BackpressureError if any limit is exceeded or the writer is not open.
   */
  public validateAdmission(byteLength: number): void {
    if (this._isClosed || this._isFailed) {
      throw new BackpressureError(
        this._failureReason
          ? `ConnectionWriter is in failed state: ${this._failureReason.message}`
          : "ConnectionWriter is closed"
      );
    }

    if (byteLength < 0 || !Number.isSafeInteger(byteLength)) {
      throw new AccountingInvariantError(
        `Invalid operation byte length: ${byteLength}`
      );
    }

    // 1. Operation count limit (queued + inFlight + newOp)
    if (this.operationCount + 1 > this.limits.maxConnectionOperations) {
      throw new BackpressureError(
        `Connection operation count limit exceeded: ${this.operationCount} + 1 > ${this.limits.maxConnectionOperations}`
      );
    }

    // 2. Connection byte capacity (connectionPendingBytes + byteLength)
    if (this.connectionPendingBytes + byteLength > this.limits.maxConnectionPendingBytes) {
      throw new BackpressureError(
        `Connection pending bytes limit exceeded: ${this.connectionPendingBytes} + ${byteLength} > ${this.limits.maxConnectionPendingBytes}`
      );
    }

    // 3. Aggregate capacity
    if (!this.aggregateTracker.canAdmit(byteLength)) {
      throw new BackpressureError(
        `Aggregate pending bytes limit exceeded: ${this.aggregateTracker.currentBytes} + ${byteLength} > ${this.aggregateTracker.maxBytes}`
      );
    }

    // 4. Physical backlog admission projection:
    // socket.bufferedAmount + queuedBytes + newOperation.byteLength <= physicalBacklogLimit
    // Note: inFlightBytes is already reflected in socket.bufferedAmount once send() is invoked.
    const projectedBacklog =
      this.socket.bufferedAmount + this._queuedBytes + byteLength;
    if (projectedBacklog > this.limits.physicalBacklogLimit) {
      throw new BackpressureError(
        `Projected physical backlog limit exceeded: ${projectedBacklog} > ${this.limits.physicalBacklogLimit}`
      );
    }
  }

  /**
   * Returns true if an operation of byteLength can be admitted without error.
   */
  public canAdmit(byteLength: number): boolean {
    try {
      this.validateAdmission(byteLength);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Admits an application frame synchronously.
   * If validation fails, throws BackpressureError without mutating any counters.
   * If validation succeeds, commits reservation synchronously and pushes to queue.
   */
  public admit(frame: ServerFrame): ApplicationFrameOperation {
    const serialized = JSON.stringify(frame);
    const byteLength = Buffer.byteLength(serialized, "utf8");

    // Pre-validate: throws synchronously on limit breach, leaving state clean
    this.validateAdmission(byteLength);

    let resolvePromise!: () => void;
    let rejectPromise!: (err: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const opId = `op-${++this._opSequence}`;
    const op: ApplicationFrameOperation = {
      id: opId,
      frame,
      serialized,
      byteLength,
      accountingPhase: "UNALLOCATED",
      sendPhase: "INITIAL",
      enqueuedAt: Date.now(),
      resolve: resolvePromise,
      reject: rejectPromise,
      promise,
    };

    // Synchronous accounting reservation commit
    this.aggregateTracker.allocate(byteLength);
    this._queuedBytes += byteLength;
    op.accountingPhase = "QUEUED";

    this.writeQueue.push(op);
    this.requestPump();

    return op;
  }

  /**
   * Enqueues an application frame, returning a Promise that resolves when
   * physical send succeeds, or rejects on error or backpressure.
   */
  public enqueue(frame: ServerFrame): Promise<void> {
    try {
      const op = this.admit(frame);
      return op.promise;
    } catch (err) {
      return Promise.reject(err);
    }
  }

  // --------------------------------------------------------------------------
  // Queue-to-In-Flight Transfer
  // --------------------------------------------------------------------------

  public transferQueuedToInFlight(op: ApplicationFrameOperation): void {
    if (op.accountingPhase !== "QUEUED") {
      throw new AccountingInvariantError(
        `Cannot transfer operation in phase ${op.accountingPhase} to IN_FLIGHT`
      );
    }
    if (this._queuedBytes < op.byteLength) {
      throw new AccountingInvariantError(
        `Queued bytes underflow during transfer: current=${this._queuedBytes}, op=${op.byteLength}`
      );
    }

    this._queuedBytes -= op.byteLength;
    this._inFlightBytes += op.byteLength;
    op.accountingPhase = "IN_FLIGHT";
    this._inFlightOperation = op;
  }

  // --------------------------------------------------------------------------
  // Accounting Release
  // --------------------------------------------------------------------------

  public releaseAccounting(op: ApplicationFrameOperation): void {
    // Exact-once idempotency: do nothing if already released
    if (op.accountingPhase === "RELEASED") {
      return;
    }

    if (op.accountingPhase === "UNALLOCATED") {
      op.accountingPhase = "RELEASED";
      return;
    }

    const bytes = op.byteLength;

    if (op.accountingPhase === "IN_FLIGHT") {
      // Pre-validate all counters before mutation to prevent partial updates
      if (this._inFlightBytes < bytes) {
        throw new AccountingInvariantError(
          `In-flight bytes underflow: current=${this._inFlightBytes}, releasing=${bytes}`
        );
      }
      if (this.aggregateTracker.currentBytes < bytes) {
        throw new AccountingInvariantError(
          `Aggregate bytes underflow: current=${this.aggregateTracker.currentBytes}, releasing=${bytes}`
        );
      }

      // Synchronous commit
      this._inFlightBytes -= bytes;
      this.aggregateTracker.release(bytes);
      op.accountingPhase = "RELEASED";
      return;
    }

    if (op.accountingPhase === "QUEUED") {
      // Pre-validate all counters before mutation to prevent partial updates
      if (this._queuedBytes < bytes) {
        throw new AccountingInvariantError(
          `Queued bytes underflow: current=${this._queuedBytes}, releasing=${bytes}`
        );
      }
      if (this.aggregateTracker.currentBytes < bytes) {
        throw new AccountingInvariantError(
          `Aggregate bytes underflow: current=${this.aggregateTracker.currentBytes}, releasing=${bytes}`
        );
      }

      // Synchronous commit
      this._queuedBytes -= bytes;
      this.aggregateTracker.release(bytes);
      op.accountingPhase = "RELEASED";
      return;
    }

    throw new AccountingInvariantError(
      `Unknown accounting phase: ${op.accountingPhase}`
    );
  }

  // --------------------------------------------------------------------------
  // Operation Settlement
  // --------------------------------------------------------------------------

  public settleOperation(
    op: ApplicationFrameOperation,
    error?: Error | undefined
  ): void {
    // Exact-once settlement check
    if (op.sendPhase === "SETTLED") {
      return;
    }

    // 1. Disarm write timeout timer
    if (op.timeoutTimer) {
      clearTimeout(op.timeoutTimer);
      op.timeoutTimer = undefined;
    }

    // 2. Commit accounting release strictly before promise settlement
    this.releaseAccounting(op);

    // 3. Mark invocation phase settled
    op.sendPhase = "SETTLED";

    // 4. Clear in-flight reference if this was the active operation
    if (this._inFlightOperation === op) {
      this._inFlightOperation = null;
    }

    // 5. Settle operation promise
    if (error) {
      op.reject(error);
    } else {
      op.resolve();
    }

    // 6. Request pump for next queued operation
    this.requestPump();

    // 7. Notify onDrain observer if write queue is now completely drained and idle
    if (
      this.writeQueue.length === 0 &&
      this._inFlightOperation === null &&
      this.onDrain
    ) {
      try {
        this.onDrain();
      } catch {
        // Safe absorption
      }
    }
  }

  // --------------------------------------------------------------------------
  // Physical Send Execution & Precedence Handling
  // --------------------------------------------------------------------------

  private executeSend(op: ApplicationFrameOperation): void {
    op.dispatchedAt = Date.now();
    op.sendPhase = "INVOKING";

    // Arm 5,000ms write timeout
    op.timeoutTimer = setTimeout(() => {
      this.handleWriteTimeout(op);
    }, this.limits.writeTimeoutMs);

    let syncCallbackFired = false;
    let syncCallbackError: Error | undefined;
    let syncThrew = false;
    let syncThrowError: Error | undefined;

    try {
      this.socket.send(op.serialized, (err?: Error) => {
        // Late callback guard: ignore if already settled (e.g. timed out)
        if (op.sendPhase === "SETTLED") {
          return;
        }

        if (op.sendPhase === "INVOKING") {
          // Callback invoked synchronously while socket.send() is executing
          // Defer settlement until socket.send() returns or throws!
          syncCallbackFired = true;
          syncCallbackError = err;
          op.sendPhase = "CALLBACK_OBSERVED";
          return;
        }

        // Asynchronous callback after socket.send() returned normally
        this.settleOperation(op, err);
      });
    } catch (err) {
      syncThrew = true;
      syncThrowError = err instanceof Error ? err : new Error(String(err));
      op.sendPhase = "THREW";
    }

    if (syncThrew) {
      // Synchronous throw takes absolute precedence over any synchronous callback!
      this.settleOperation(op, syncThrowError);
    } else if (syncCallbackFired) {
      // Callback fired synchronously without socket.send() throwing
      this.settleOperation(op, syncCallbackError);
    } else {
      // socket.send() returned normally, awaiting async callback
      op.sendPhase = "RETURNED";
    }
  }

  // --------------------------------------------------------------------------
  // Timeout Handling
  // --------------------------------------------------------------------------

  private handleWriteTimeout(op: ApplicationFrameOperation): void {
    if (op.sendPhase === "SETTLED" || op.accountingPhase === "RELEASED") {
      return;
    }

    const timeoutError = new Error(
      `Write operation timed out after ${this.limits.writeTimeoutMs}ms`
    );
    this._isFailed = true;
    this._failureReason = timeoutError;

    if (this.onWriterFailure) {
      try {
        this.onWriterFailure(timeoutError);
      } catch {
        // Safe absorption
      }
    }

    this.settleOperation(op, timeoutError);
  }

  // --------------------------------------------------------------------------
  // Non-Recursive Writer Pump Loop
  // --------------------------------------------------------------------------

  public requestPump(): void {
    if (this._isPumping) {
      this._pumpRequested = true;
      return;
    }
    this.runPumpLoop();
  }

  private runPumpLoop(): void {
    if (this._isPumping) return;
    this._isPumping = true;

    try {
      let dispatchCountInTurn = 0;

      while (true) {
        this._pumpRequested = false;

        // Cannot proceed if writer is failed or closed
        if (this._isFailed || this._isClosed) {
          break;
        }

        // Invariant: at most one active send invocation
        if (this._inFlightOperation !== null) {
          break;
        }

        // Queue empty?
        if (this.writeQueue.length === 0) {
          break;
        }

        // Dispatch budget per scheduling turn
        if (dispatchCountInTurn >= this.limits.dispatchBudget) {
          if (!this._yieldScheduled) {
            this._yieldScheduled = true;
            setImmediate(() => {
              this._yieldScheduled = false;
              this.requestPump();
            });
          }
          break;
        }

        const nextOp = this.writeQueue[0];
        if (!nextOp) {
          break;
        }

        // Check if nextOp timed out waiting for transport backpressure
        if (Date.now() - nextOp.enqueuedAt >= this.limits.writeTimeoutMs) {
          this.writeQueue.shift();
          const timeoutError = new Error(
            `Write operation timed out waiting for transport backpressure after ${this.limits.writeTimeoutMs}ms`
          );
          this._isFailed = true;
          this._failureReason = timeoutError;
          if (this.onWriterFailure) {
            try {
              this.onWriterFailure(timeoutError);
            } catch {
              // Safe absorption
            }
          }
          this.settleOperation(nextOp, timeoutError);
          break;
        }

        // Dispatch-time physical backlog check:
        // socket.bufferedAmount + operation.byteLength <= physicalBacklogLimit
        if (
          this.socket.bufferedAmount + nextOp.byteLength >
          this.limits.physicalBacklogLimit
        ) {
          // Transport congested. Ensure only ONE backpressure retry timer is armed.
          if (!this._backpressureTimer) {
            this._backpressureTimer = setTimeout(() => {
              this._backpressureTimer = null;
              this.requestPump();
            }, this.limits.backpressureCheckIntervalMs);
          }
          break; // Pause pump until retry timer fires
        }

        // If backpressure timer was armed but transport is now clear, clear it
        if (this._backpressureTimer) {
          clearTimeout(this._backpressureTimer);
          this._backpressureTimer = null;
        }

        // Dequeue next operation
        this.writeQueue.shift();
        dispatchCountInTurn++;

        // Transfer accounting: QUEUED -> IN_FLIGHT
        this.transferQueuedToInFlight(nextOp);

        // Execute physical send
        this.executeSend(nextOp);

        // If write is in-flight (async callback pending), pause pump loop
        if (this._inFlightOperation !== null) {
          break;
        }

        // If write completed synchronously, loop continues to next queued item!
      }
    } finally {
      this._isPumping = false;
    }

    // If another pump was requested while loop was finishing and writer is idle, resume pump
    if (
      this._pumpRequested &&
      !this._isPumping &&
      this._inFlightOperation === null &&
      !this._isFailed &&
      !this._isClosed
    ) {
      this.runPumpLoop();
    }
  }

  // --------------------------------------------------------------------------
  // Lifecycle Management
  // --------------------------------------------------------------------------

  /**
   * Closes the writer, rejecting any queued operations and clearing timers.
   */
  public close(reason = "ConnectionWriter closed"): void {
    if (this._isClosed) return;
    this._isClosed = true;

    if (this._backpressureTimer) {
      clearTimeout(this._backpressureTimer);
      this._backpressureTimer = null;
    }

    const purgeError = new BackpressureError(reason);
    while (this.writeQueue.length > 0) {
      const op = this.writeQueue.shift();
      if (op) {
        this.settleOperation(op, purgeError);
      }
    }
  }

  /**
   * Marks the writer as failed, rejects queued operations, and notifies observers.
   */
  public fail(error: Error): void {
    if (this._isFailed) return;
    this._isFailed = true;
    this._failureReason = error;

    if (this._backpressureTimer) {
      clearTimeout(this._backpressureTimer);
      this._backpressureTimer = null;
    }

    if (this.onWriterFailure) {
      try {
        this.onWriterFailure(error);
      } catch {
        // Safe absorption
      }
    }

    while (this.writeQueue.length > 0) {
      const op = this.writeQueue.shift();
      if (op) {
        this.settleOperation(op, error);
      }
    }
  }
}
