import { describe, expect, it, vi } from "vitest";
import {
  ConnectionLifecycle,
} from "../../src/realtime/connection-lifecycle.js";
import {
  ConnectionWriter,
  InMemoryAggregateTracker,
} from "../../src/realtime/connection-writer.js";
import {
  CloseCode,
  type LifecycleWebSocket,
  type ServerFrame,
} from "../../src/realtime/types.js";
import { BackpressureError } from "../../src/realtime/errors.js";

// ============================================================================
// Test Mock Lifecycle WebSocket
// ============================================================================

interface MockLifecycleSocketOptions {
  bufferedAmount?: number;
  readyState?: number;
  terminateThrowsTimes?: number;
  closeThrowsTimes?: number;
  sendBehavior?: "sync" | "async" | "hang";
}

class MockLifecycleWebSocket implements LifecycleWebSocket {
  public bufferedAmount = 0;
  public readyState = 1; // 1 = OPEN, 2 = CLOSING, 3 = CLOSED
  public sentFrames: string[] = [];
  public closedWithCode: number | null = null;
  public closedWithReason: string | null = null;
  public terminateCallCount = 0;
  public closeCallCount = 0;
  public listeners: Record<string, Array<(...args: any[]) => void>> = {};
  public terminateThrowsTimes = 0;
  public closeThrowsTimes = 0;
  public sendBehavior: "sync" | "async" | "hang" = "sync";
  public pendingSendCallbacks: Array<(err?: Error) => void> = [];

  constructor(options?: MockLifecycleSocketOptions) {
    if (options?.bufferedAmount !== undefined)
      this.bufferedAmount = options.bufferedAmount;
    if (options?.readyState !== undefined)
      this.readyState = options.readyState;
    if (options?.terminateThrowsTimes !== undefined)
      this.terminateThrowsTimes = options.terminateThrowsTimes;
    if (options?.closeThrowsTimes !== undefined)
      this.closeThrowsTimes = options.closeThrowsTimes;
    if (options?.sendBehavior !== undefined)
      this.sendBehavior = options.sendBehavior;
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.sentFrames.push(data);
    if (this.sendBehavior === "sync") {
      if (cb) cb();
      return;
    }
    if (this.sendBehavior === "hang") {
      return;
    }
    if (cb) {
      this.pendingSendCallbacks.push(cb);
    }
  }

  flushOne(): void {
    const cb = this.pendingSendCallbacks.shift();
    if (cb) cb();
  }

  flushAll(): void {
    while (this.pendingSendCallbacks.length > 0) {
      this.flushOne();
    }
  }

  close(code?: number, reason?: string): void {
    this.closeCallCount++;
    if (this.closeThrowsTimes > 0) {
      this.closeThrowsTimes--;
      throw new Error("Mock close threw");
    }
    this.readyState = 2; // CLOSING
    this.closedWithCode = code ?? 1000;
    this.closedWithReason = reason ?? "";
  }

  terminate(): void {
    this.terminateCallCount++;
    if (this.terminateThrowsTimes > 0) {
      this.terminateThrowsTimes--;
      throw new Error("Mock terminate threw");
    }
  }

  on(event: "close" | "error" | string, listener: (...args: any[]) => void): this {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(listener);
    return this;
  }

  removeListener(event: string, listener: (...args: any[]) => void): this {
    if (!this.listeners[event]) return this;
    this.listeners[event] = this.listeners[event].filter((l) => l !== listener);
    return this;
  }

  emit(event: "close", code: number, reason: Buffer): void;
  emit(event: "error", err: Error): void;
  emit(event: string, ...args: any[]): void {
    if (event === "close") {
      this.readyState = 3; // CLOSED
    }
    const list = this.listeners[event] ? [...this.listeners[event]] : [];
    for (const l of list) {
      l(...args);
    }
  }
}

function makeFrame(seq: number): ServerFrame {
  return {
    type: "subscribed",
    projectId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    currentSeq: seq,
  };
}

describe("Stage 2: Connection Lifecycle & Teardown", () => {
  // ==========================================================================
  // Termination Supervision Tests (TEST-TRM-01 to TEST-TRM-04)
  // ==========================================================================

  it("TEST-TRM-01: socket.terminate() throws on first call, succeeds on retry", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockLifecycleWebSocket({ terminateThrowsTimes: 1 });
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({
        socket,
        writer,
        limits: {
          terminationRetryIntervalMs: 100,
          maxTerminationAttempts: 3,
        },
      });

      lifecycle.executePhysicalTermination("Test termination throw");

      // First attempt threw
      expect(socket.terminateCallCount).toBe(1);
      expect(lifecycle.terminationState.terminationCallThrew).toBe(true);
      expect(lifecycle.terminationState.terminationInProgress).toBe(false);
      expect(lifecycle.hasActiveTerminationRetryTimer).toBe(true);

      // Advance timers by retry interval (100ms)
      vi.advanceTimersByTime(100);

      // Second attempt succeeded (call returned normally)
      expect(socket.terminateCallCount).toBe(2);
      expect(lifecycle.terminationState.terminationCallThrew).toBe(false);
      expect(lifecycle.terminationState.terminationCallReturned).toBe(true);
      expect(lifecycle.hasActiveTerminationRetryTimer).toBe(false);

      // Native close observed
      socket.emit("close", 1006, Buffer.from(""));
      expect(lifecycle.terminationState.nativeCloseObserved).toBe(true);
      expect(lifecycle.isTerminal).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("TEST-TRM-02: socket.terminate() throws 3 consecutive times up to budget", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockLifecycleWebSocket({ terminateThrowsTimes: 10 }); // Always throws
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({
        socket,
        writer,
        limits: {
          terminationRetryIntervalMs: 100,
          maxTerminationAttempts: 3,
        },
      });

      lifecycle.executePhysicalTermination("Persistent throw");

      // Attempt 1: 100ms backoff
      expect(socket.terminateCallCount).toBe(1);
      vi.advanceTimersByTime(100);

      // Attempt 2: 200ms backoff
      expect(socket.terminateCallCount).toBe(2);
      vi.advanceTimersByTime(200);

      // Attempt 3: Max budget reached
      expect(socket.terminateCallCount).toBe(3);
      expect(lifecycle.terminationState.terminationAttemptCount).toBe(3);
      expect(lifecycle.hasActiveTerminationRetryTimer).toBe(false);

      // Advance further; no more retries scheduled
      vi.advanceTimersByTime(1000);
      expect(socket.terminateCallCount).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("TEST-TRM-03: Native 'close' event fires while termination retry is pending", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockLifecycleWebSocket({ terminateThrowsTimes: 1 });
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({
        socket,
        writer,
        limits: { terminationRetryIntervalMs: 100 },
      });

      lifecycle.executePhysicalTermination("Retry pending");
      expect(lifecycle.hasActiveTerminationRetryTimer).toBe(true);

      // Before 100ms expires, transport fires native close
      socket.emit("close", 1006, Buffer.from(""));

      expect(lifecycle.terminationState.nativeCloseObserved).toBe(true);
      expect(lifecycle.hasActiveTerminationRetryTimer).toBe(false);

      // Advance timers: retry should NOT fire because native close observed
      vi.advanceTimersByTime(500);
      expect(socket.terminateCallCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("TEST-TRM-04: socket.terminate() returns cleanly before native close", () => {
    const socket = new MockLifecycleWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });

    lifecycle.executePhysicalTermination("Clean terminate");

    expect(socket.terminateCallCount).toBe(1);
    expect(lifecycle.terminationState.terminationCallReturned).toBe(true);
    expect(lifecycle.terminationState.nativeCloseObserved).toBe(false);

    // Now transport emits close
    socket.emit("close", 1006, Buffer.from(""));
    expect(lifecycle.terminationState.nativeCloseObserved).toBe(true);
  });

  // ==========================================================================
  // Idempotent Cleanup Tests (TEST-CLN-01 to TEST-CLN-04)
  // ==========================================================================

  it("TEST-CLN-01: Terminal cleanup happens exactly once (idempotent)", () => {
    const socket = new MockLifecycleWebSocket();
    const writer = new ConnectionWriter({ socket });
    const terminalSpy = vi.fn();
    const lifecycle = new ConnectionLifecycle({
      socket,
      writer,
      onTerminal: terminalSpy,
    });

    lifecycle.markTerminal("First call");
    expect(lifecycle.isTerminal).toBe(true);
    expect(terminalSpy).toHaveBeenCalledTimes(1);

    // Second call is idempotent no-op
    lifecycle.markTerminal("Second call");
    expect(terminalSpy).toHaveBeenCalledTimes(1);
  });

  it("TEST-CLN-02: Diagnostic logger errors during cleanup are safely absorbed", () => {
    const socket = new MockLifecycleWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({
      socket,
      writer,
      onDiagnostic: () => {
        throw new Error("Logger exploded");
      },
    });

    // Must not throw even though onDiagnostic throws
    expect(() => {
      lifecycle.terminateAbrupt(new Error("Abrupt socket crash"));
    }).not.toThrow();

    expect(lifecycle.isTerminal).toBe(true);
  });

  it("TEST-CLN-03: All timers are disarmed and nulled upon terminal transition", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockLifecycleWebSocket({
        sendBehavior: "async",
        terminateThrowsTimes: 1,
      });
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({
        socket,
        writer,
        limits: {
          drainTimeoutMs: 5000,
          closeHandshakeTimeoutMs: 1000,
          terminationRetryIntervalMs: 100,
        },
      });

      // Start graceful close with drain timer
      writer.enqueue(makeFrame(1));
      lifecycle.initiateGracefulClose();
      expect(lifecycle.hasActiveDrainTimer).toBe(true);

      // Also trigger a termination retry
      lifecycle.executePhysicalTermination("Force terminate");
      expect(lifecycle.hasActiveTerminationRetryTimer).toBe(true);

      // Now mark terminal
      lifecycle.markTerminal("Forced termination");

      expect(lifecycle.hasActiveDrainTimer).toBe(false);
      expect(lifecycle.hasActiveCloseHandshakeTimer).toBe(false);
      expect(lifecycle.hasActiveTerminationRetryTimer).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("TEST-CLN-04: Pure derived isCleanupCompleted() predicate accurately checks state", () => {
    const socket = new MockLifecycleWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });

    // Open connection is not cleaned up
    expect(lifecycle.isCleanupCompleted()).toBe(false);

    // Terminal transition and close
    lifecycle.markTerminal("Test complete");
    socket.emit("close", 1000, Buffer.from(""));

    expect(lifecycle.isCleanupCompleted()).toBe(true);
  });

  // ==========================================================================
  // Lifecycle State Machine & Close Semantics Tests (TEST-LFC-01 to TEST-LFC-07)
  // ==========================================================================

  it("TEST-LFC-01: Monotonic state transitions reject new application writes", async () => {
    const socket = new MockLifecycleWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });

    expect(lifecycle.state).toBe("OPEN");
    expect(lifecycle.isOpen).toBe(true);

    // Enqueue succeeds while OPEN
    await lifecycle.enqueue(makeFrame(1));

    // Transition to CLOSING
    lifecycle.initiateGracefulClose();
    expect(lifecycle.state).toBe("CLOSING");
    expect(lifecycle.isClosing).toBe(true);

    // New writes rejected while CLOSING
    await expect(lifecycle.enqueue(makeFrame(2))).rejects.toThrow(
      BackpressureError
    );

    // Transition to TERMINAL
    lifecycle.markTerminal("Finished");
    expect(lifecycle.state).toBe("TERMINAL");
    expect(lifecycle.isTerminal).toBe(true);

    // New writes rejected while TERMINAL
    await expect(lifecycle.enqueue(makeFrame(3))).rejects.toThrow(
      BackpressureError
    );

    // Monotonicity: cannot reopen
    lifecycle.initiateGracefulClose();
    expect(lifecycle.state).toBe("TERMINAL");
  });

  it("TEST-LFC-02: Graceful server-initiated close drains writes before close frame", async () => {
    const socket = new MockLifecycleWebSocket({ sendBehavior: "async" });
    let drainedNotified = false;
    const writer = new ConnectionWriter({
      socket,
      onDrain: () => {
        drainedNotified = true;
        lifecycle.handleWriterDrained();
      },
    });
    const lifecycle = new ConnectionLifecycle({ socket, writer });

    const p1 = writer.enqueue(makeFrame(1));
    const p2 = writer.enqueue(makeFrame(2));

    lifecycle.initiateGracefulClose(CloseCode.GOING_AWAY, "Server maintenance");
    expect(lifecycle.isClosing).toBe(true);

    // Close frame not sent yet because 2 writes are pending
    expect(socket.closeCallCount).toBe(0);

    // Flush first write
    socket.flushOne();
    await p1;
    expect(socket.closeCallCount).toBe(0);

    // Flush second write: queue now drained!
    socket.flushOne();
    await p2;

    expect(drainedNotified).toBe(true);
    expect(socket.closeCallCount).toBe(1);
    expect(socket.closedWithCode).toBe(CloseCode.GOING_AWAY);
    expect(socket.closedWithReason).toBe("Server maintenance");
  });

  it("TEST-LFC-03: Graceful close drain deadline expires and purges remaining writes", async () => {
    vi.useFakeTimers();
    try {
      const socket = new MockLifecycleWebSocket({ sendBehavior: "hang" });
      const aggregate = new InMemoryAggregateTracker();
      const writer = new ConnectionWriter({
        socket,
        aggregateTracker: aggregate,
      });
      const lifecycle = new ConnectionLifecycle({
        socket,
        writer,
        limits: { drainTimeoutMs: 5000, closeHandshakeTimeoutMs: 1000 },
      });

      const p1 = writer.enqueue(makeFrame(1));
      const p2 = writer.enqueue(makeFrame(2));

      lifecycle.initiateGracefulClose(CloseCode.GOING_AWAY, "Server retiring");
      expect(lifecycle.hasActiveDrainTimer).toBe(true);

      // Advance past 5,000ms drain deadline
      vi.advanceTimersByTime(5000);

      // Queued write p2 was purged; p1 timed out
      await expect(p2).rejects.toThrow(BackpressureError);
      await expect(p1).rejects.toThrow();

      // Close frame was dispatched
      expect(socket.closeCallCount).toBe(1);
      expect(socket.closedWithCode).toBe(CloseCode.GOING_AWAY);

      // Now handshake timeout expires
      expect(lifecycle.hasActiveCloseHandshakeTimer).toBe(true);
      vi.advanceTimersByTime(1000);

      // Escalated to terminate!
      expect(socket.terminateCallCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("TEST-LFC-04: Peer-initiated close purges queued writes immediately without drain", async () => {
    const socket = new MockLifecycleWebSocket({ sendBehavior: "async" });
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });

    const p1 = writer.enqueue(makeFrame(1)); // In-flight
    const p2 = writer.enqueue(makeFrame(2)); // Queued

    // Peer initiates close
    socket.emit("close", 1000, Buffer.from("Normal client disconnect"));

    expect(lifecycle.isTerminal).toBe(true);
    expect(lifecycle.closeInitiator).toBe("PEER");

    // Queued write p2 is rejected immediately without waiting to drain
    await expect(p2).rejects.toThrow(BackpressureError);

    // Valid peer close handshake: socket.terminate was NOT called
    expect(socket.terminateCallCount).toBe(0);
  });

  it("TEST-LFC-05: Security-terminal close (4401) purges queue and escalates to terminate", async () => {
    vi.useFakeTimers();
    try {
      const socket = new MockLifecycleWebSocket({ sendBehavior: "async" });
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({
        socket,
        writer,
        limits: { closeHandshakeTimeoutMs: 1000 },
      });

      const p1 = writer.enqueue(makeFrame(1)).catch(() => {});
      const p2 = writer.enqueue(makeFrame(2));

      // Security termination: Session revoked
      lifecycle.terminateSecurity(
        CloseCode.SESSION_REVOKED,
        "Session has been revoked"
      );

      expect(lifecycle.closeInitiator).toBe("SECURITY_TERMINAL");
      expect(socket.closeCallCount).toBe(1);
      expect(socket.closedWithCode).toBe(CloseCode.SESSION_REVOKED);

      // Unsent writes rejected immediately
      await expect(p2).rejects.toThrow();

      // Handshake deadline expires without client close
      vi.advanceTimersByTime(1000);

      // Escalates to physical termination
      expect(socket.terminateCallCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("TEST-LFC-06: Abrupt socket error immediately triggers terminal teardown", () => {
    const socket = new MockLifecycleWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });

    // Native transport error
    socket.emit("error", new Error("ECONNRESET"));

    expect(lifecycle.isTerminal).toBe(true);
    expect(lifecycle.closeInitiator).toBe("ABRUPT_FAILURE");
    expect(socket.terminateCallCount).toBe(1);
  });

  it("TEST-LFC-07: Connection shutdown initiates graceful close and awaits completion", async () => {
    const socket = new MockLifecycleWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });

    const shutdownPromise = lifecycle.shutdown(
      CloseCode.GOING_AWAY,
      "Graceful shutdown"
    );

    // Simulate transport completing closure
    socket.emit("close", 1001, Buffer.from(""));

    await shutdownPromise;

    expect(lifecycle.isTerminal).toBe(true);
    expect(socket.closedWithCode).toBe(CloseCode.GOING_AWAY);
  });
});
