import { CloseCode, type SessionRevalidatorOptions } from "./types.js";
import type { ConnectionLifecycle } from "./connection-lifecycle.js";

/**
 * Supervises authenticated session validity throughout the lifetime of a WebSocket connection.
 * Periodically revalidates the session (default every 60s) using single-flight execution,
 * distinguishes session revocation from transient infrastructure failures,
 * and ensures race-safe teardown integration with Stage 2 ConnectionLifecycle.
 */
export class SessionRevalidator {
  public readonly connectionId: string;
  public readonly lifecycle: ConnectionLifecycle;
  public readonly intervalMs: number;
  public readonly maxConsecutiveFailures: number;

  private readonly _revalidateSession: () => Promise<{
    valid: boolean;
    error?: unknown;
  }>;
  private readonly _onDiagnostic?:
    | ((context: string, error: unknown) => void)
    | undefined;

  private _timer: NodeJS.Timeout | null = null;
  private _isRevalidating = false;
  private _consecutiveFailures = 0;
  private _isStopped = false;
  private _unsubscribeLifecycle: (() => void) | null = null;

  constructor(options: SessionRevalidatorOptions) {
    this.connectionId = options.connectionId;
    this.lifecycle = options.lifecycle;
    this._revalidateSession = options.revalidateSession;
    this._onDiagnostic = options.onDiagnostic;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;

    // If constructed on an already closing/terminal connection, immediately stop
    if (this.lifecycle.isTerminal || this.lifecycle.isClosing) {
      this._isStopped = true;
      return;
    }

    try {
      this._unsubscribeLifecycle = this.lifecycle.onTeardown(() => {
        this.stop();
      });
    } catch {
      this.stop();
      return;
    }

    if (options.autoStart !== false) {
      this.start();
    }
  }

  get isStopped(): boolean {
    return this._isStopped;
  }

  get isRevalidating(): boolean {
    return this._isRevalidating;
  }

  get consecutiveFailures(): number {
    return this._consecutiveFailures;
  }

  /**
   * Starts periodic session revalidation.
   */
  public start(): void {
    if (this._isStopped || this._timer) return;

    this._timer = setInterval(() => {
      void this.revalidate();
    }, this.intervalMs);

    if (typeof this._timer.unref === "function") {
      this._timer.unref();
    }
  }

  /**
   * Stops session revalidation and cleans up timers and observers.
   * Completely idempotent.
   */
  public stop(): void {
    if (this._isStopped) return;
    this._isStopped = true;

    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }

    if (this._unsubscribeLifecycle) {
      try {
        this._unsubscribeLifecycle();
      } catch {
        // Lifecycle unsubscription cleanup errors safely ignored
      } finally {
        this._unsubscribeLifecycle = null;
      }
    }
  }

  /**
   * Performs an explicit revalidation cycle.
   * Enforces single-flight concurrency: if already revalidating, returns false immediately.
   */
  public async revalidate(): Promise<boolean> {
    if (
      this._isStopped ||
      this.lifecycle.isTerminal ||
      this.lifecycle.isClosing
    ) {
      return false;
    }

    // Single-flight lock per connection
    if (this._isRevalidating) {
      return false;
    }

    this._isRevalidating = true;
    try {
      const result = await this._revalidateSession();

      // Guard against late asynchronous completion after teardown
      if (
        this._isStopped ||
        this.lifecycle.isTerminal ||
        this.lifecycle.isClosing
      ) {
        return false;
      }

      if (result.error !== undefined) {
        // Infrastructure failure (e.g. database timeout, network error)
        this._consecutiveFailures++;
        this.safeRecordDiagnostic(
          "SessionRevalidationInfrastructureFailure",
          result.error
        );

        if (this._consecutiveFailures >= this.maxConsecutiveFailures) {
          this.stop();
          this.lifecycle.terminateSecurity(
            CloseCode.AUTH_TIMEOUT,
            "Authentication service unavailable"
          );
          return false;
        }
        return false;
      }

      if (!result.valid) {
        // Session explicitly revoked or expired
        this._consecutiveFailures = 0;
        this.stop();
        this.lifecycle.terminateSecurity(
          CloseCode.SESSION_REVOKED,
          "Session expired or revoked"
        );
        return false;
      }

      // Valid session: reset consecutive failures counter
      this._consecutiveFailures = 0;
      return true;
    } catch (err) {
      // Uncaught exception during revalidation callback
      if (
        this._isStopped ||
        this.lifecycle.isTerminal ||
        this.lifecycle.isClosing
      ) {
        return false;
      }

      this._consecutiveFailures++;
      this.safeRecordDiagnostic("SessionRevalidationError", err);

      if (this._consecutiveFailures >= this.maxConsecutiveFailures) {
        this.stop();
        this.lifecycle.terminateSecurity(
          CloseCode.AUTH_TIMEOUT,
          "Authentication service unavailable"
        );
        return false;
      }
      return false;
    } finally {
      this._isRevalidating = false;
    }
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
