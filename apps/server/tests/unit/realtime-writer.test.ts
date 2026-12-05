import { describe, expect, it, vi } from "vitest";
import {
  ConnectionWriter,
  InMemoryAggregateTracker,
} from "../../src/realtime/connection-writer.js";
import {
  AccountingInvariantError,
  BackpressureError,
} from "../../src/realtime/errors.js";
import {
  type ApplicationFrameOperation,
  type MinimalWebSocket,
  type ServerFrame,
  WRITER_LIMITS,
} from "../../src/realtime/types.js";

// ============================================================================
// Test Mock WebSocket
// ============================================================================

interface MockSocketOptions {
  bufferedAmount?: number;
  readyState?: number;
  sendBehavior?:
    | "sync"
    | "async"
    | "sync-throw"
    | "callback-then-throw"
    | "hang"
    | "error";
  sendError?: Error;
}

class MockWebSocket implements MinimalWebSocket {
  public bufferedAmount: number = 0;
  public readyState: number = 1;
  public sentFrames: string[] = [];
  public activeSends = 0;
  public maxConcurrentSends = 0;
  public sendBehavior:
    | "sync"
    | "async"
    | "sync-throw"
    | "callback-then-throw"
    | "hang"
    | "error" = "async";
  public sendError?: Error | undefined;
  public pendingCallbacks: Array<(err?: Error) => void> = [];

  constructor(options?: MockSocketOptions) {
    if (options?.bufferedAmount !== undefined)
      this.bufferedAmount = options.bufferedAmount;
    if (options?.readyState !== undefined)
      this.readyState = options.readyState;
    if (options?.sendBehavior !== undefined)
      this.sendBehavior = options.sendBehavior;
    if (options?.sendError !== undefined)
      this.sendError = options.sendError;
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.activeSends++;
    if (this.activeSends > this.maxConcurrentSends) {
      this.maxConcurrentSends = this.activeSends;
    }
    this.sentFrames.push(data);

    if (this.sendBehavior === "sync") {
      this.activeSends--;
      if (cb) cb();
      return;
    }

    if (this.sendBehavior === "sync-throw") {
      this.activeSends--;
      throw this.sendError ?? new Error("Synchronous socket send error");
    }

    if (this.sendBehavior === "callback-then-throw") {
      this.activeSends--;
      if (cb) cb();
      throw this.sendError ?? new Error("Throw after synchronous callback");
    }

    if (this.sendBehavior === "error") {
      this.activeSends--;
      if (cb) cb(this.sendError ?? new Error("Callback socket error"));
      return;
    }

    if (this.sendBehavior === "hang") {
      // Hang indefinitely
      return;
    }

    // Default: async pending flush
    if (cb) {
      this.pendingCallbacks.push((err?: Error) => {
        this.activeSends--;
        cb(err);
      });
    } else {
      this.activeSends--;
    }
  }

  flushOne(err?: Error): boolean {
    const cb = this.pendingCallbacks.shift();
    if (cb) {
      cb(err);
      return true;
    }
    return false;
  }

  flushAll(err?: Error): number {
    let count = 0;
    while (this.pendingCallbacks.length > 0) {
      this.flushOne(err);
      count++;
    }
    return count;
  }
}

function makeFrame(seq: number): ServerFrame {
  return {
    type: "subscribed",
    projectId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    currentSeq: seq,
  };
}

describe("Stage 1: Outbound Writer & Accounting", () => {
  // ==========================================================================
  // Accounting Tests (TEST-ACC-01 to TEST-ACC-10)
  // ==========================================================================

  it("TEST-ACC-01: Successful admission accounting", async () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const aggregate = new InMemoryAggregateTracker();
    const writer = new ConnectionWriter({ socket, aggregateTracker: aggregate });

    const frame = makeFrame(1);
    const serialized = JSON.stringify(frame);
    const expectedBytes = Buffer.byteLength(serialized, "utf8");

    const sendPromise = writer.enqueue(frame);

    // After admission, the pump transferred the operation to in-flight
    expect(writer.queuedBytes).toBe(0);
    expect(writer.inFlightBytes).toBe(expectedBytes);
    expect(writer.connectionPendingBytes).toBe(expectedBytes);
    expect(aggregate.currentBytes).toBe(expectedBytes);
    expect(writer.operationCount).toBe(1);

    // Complete the physical send
    socket.flushAll();
    await sendPromise;

    // After release, all counters are 0
    expect(writer.queuedBytes).toBe(0);
    expect(writer.inFlightBytes).toBe(0);
    expect(writer.connectionPendingBytes).toBe(0);
    expect(aggregate.currentBytes).toBe(0);
    expect(writer.operationCount).toBe(0);
  });

  it("TEST-ACC-02: Capacity rejection without partial mutation", async () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const aggregate = new InMemoryAggregateTracker();
    const writer = new ConnectionWriter({
      socket,
      aggregateTracker: aggregate,
      limits: {
        maxConnectionOperations: 2,
        maxConnectionPendingBytes: 150,
      },
    });

    const frame = makeFrame(1);
    const opBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");

    // Admit first frame (around 80 bytes)
    const p0 = writer.enqueue(frame);
    socket.flushAll();
    await p0;
    expect(writer.connectionPendingBytes).toBe(0);

    // Now re-fill up to capacity limit:
    // First op
    const p1 = writer.enqueue(makeFrame(2));
    expect(writer.connectionPendingBytes).toBe(opBytes);
    expect(aggregate.currentBytes).toBe(opBytes);

    // Second op breaches byte limit (opBytes * 2 > 150)
    await expect(writer.enqueue(makeFrame(3))).rejects.toThrow(
      BackpressureError
    );

    // Verify counters were untouched by failed admission
    expect(writer.connectionPendingBytes).toBe(opBytes);
    expect(aggregate.currentBytes).toBe(opBytes);
    expect(writer.queueLength).toBe(0);

    // Test operation count limit
    const writerCount = new ConnectionWriter({
      socket,
      aggregateTracker: aggregate,
      limits: {
        maxConnectionOperations: 1,
      },
    });

    const pCount1 = writerCount.enqueue(makeFrame(10));
    // Breaches maxConnectionOperations: 1 + 1 > 1
    await expect(writerCount.enqueue(makeFrame(11))).rejects.toThrow(
      BackpressureError
    );

    socket.flushAll();
    await p1;
    await pCount1;
  });

  it("TEST-ACC-03: Queued-to-in-flight transfer neutrality", async () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const aggregate = new InMemoryAggregateTracker();
    const writer = new ConnectionWriter({ socket, aggregateTracker: aggregate });

    const f1 = makeFrame(1);
    const f2 = makeFrame(2);
    const b1 = Buffer.byteLength(JSON.stringify(f1), "utf8");
    const b2 = Buffer.byteLength(JSON.stringify(f2), "utf8");

    const p1 = writer.enqueue(f1);
    const p2 = writer.enqueue(f2);

    // f1 is in-flight; f2 is queued
    expect(writer.inFlightBytes).toBe(b1);
    expect(writer.queuedBytes).toBe(b2);
    expect(writer.connectionPendingBytes).toBe(b1 + b2);
    expect(aggregate.currentBytes).toBe(b1 + b2);

    // Flush f1: f2 moves from queued to in-flight
    socket.flushOne();
    await p1;

    // Invariant: during and after transfer of f2, connectionPendingBytes and aggregate are strictly b2
    expect(writer.inFlightBytes).toBe(b2);
    expect(writer.queuedBytes).toBe(0);
    expect(writer.connectionPendingBytes).toBe(b2);
    expect(aggregate.currentBytes).toBe(b2);

    socket.flushOne();
    await p2;
    expect(writer.connectionPendingBytes).toBe(0);
    expect(aggregate.currentBytes).toBe(0);
  });

  it("TEST-ACC-04: Successful release commits before promise resolves", async () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const aggregate = new InMemoryAggregateTracker();
    const writer = new ConnectionWriter({ socket, aggregateTracker: aggregate });

    let pendingBytesObservedInPromise = -1;
    let aggregateBytesObservedInPromise = -1;

    const opPromise = writer.enqueue(makeFrame(1)).then(() => {
      // Must observe 0 pending bytes strictly inside the promise resolution handler
      pendingBytesObservedInPromise = writer.connectionPendingBytes;
      aggregateBytesObservedInPromise = aggregate.currentBytes;
    });

    socket.flushAll();
    await opPromise;

    expect(pendingBytesObservedInPromise).toBe(0);
    expect(aggregateBytesObservedInPromise).toBe(0);
  });

  it("TEST-ACC-05: Failed release invariant validation without partial mutation", () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const aggregate = new InMemoryAggregateTracker();
    const writer = new ConnectionWriter({ socket, aggregateTracker: aggregate });

    // Admit valid op
    const op = writer.admit(makeFrame(1));
    const originalInFlight = writer.inFlightBytes;
    const originalQueued = writer.queuedBytes;
    const originalAggregate = aggregate.currentBytes;

    // Create a corrupted op with byte length greater than in-flight counter
    const corruptedOp: ApplicationFrameOperation = {
      ...op,
      byteLength: 999_999, // Way larger than tracked counters
      accountingPhase: "IN_FLIGHT",
    };

    // releaseAccounting must throw AccountingInvariantError
    expect(() => writer.releaseAccounting(corruptedOp)).toThrow(
      AccountingInvariantError
    );

    // Verify neither connection counter nor aggregate tracker was mutated
    expect(writer.inFlightBytes).toBe(originalInFlight);
    expect(writer.queuedBytes).toBe(originalQueued);
    expect(aggregate.currentBytes).toBe(originalAggregate);

    // Clean up
    socket.flushAll();
  });

  it("TEST-ACC-06: Aggregate capacity enforcement across multiple writers", async () => {
    const aggregate = new InMemoryAggregateTracker(150); // Shared small aggregate capacity
    const socket1 = new MockWebSocket({ sendBehavior: "async" });
    const socket2 = new MockWebSocket({ sendBehavior: "async" });

    const writer1 = new ConnectionWriter({
      socket: socket1,
      aggregateTracker: aggregate,
    });
    const writer2 = new ConnectionWriter({
      socket: socket2,
      aggregateTracker: aggregate,
    });

    const frame = makeFrame(1);
    const opBytes = Buffer.byteLength(JSON.stringify(frame), "utf8"); // ~80 bytes

    // Writer 1 admits frame 1 (~80 bytes)
    const p1 = writer1.enqueue(frame);
    expect(aggregate.currentBytes).toBe(opBytes);

    // Writer 2 attempts to admit another ~80 bytes frame (80 + 80 = 160 > 150)
    await expect(writer2.enqueue(frame)).rejects.toThrow(BackpressureError);

    // Writer 2's failure leaves aggregate tracker unchanged and writer 2 at 0
    expect(writer2.connectionPendingBytes).toBe(0);
    expect(aggregate.currentBytes).toBe(opBytes);

    // Writer 1 completes send, releasing aggregate capacity
    socket1.flushAll();
    await p1;
    expect(aggregate.currentBytes).toBe(0);

    // Now Writer 2 can admit successfully
    const p2 = writer2.enqueue(frame);
    expect(aggregate.currentBytes).toBe(opBytes);

    socket2.flushAll();
    await p2;
    expect(aggregate.currentBytes).toBe(0);
  });

  it("TEST-ACC-07: Aggregate release consistency", async () => {
    const aggregate = new InMemoryAggregateTracker();
    const sockets = [
      new MockWebSocket({ sendBehavior: "async" }),
      new MockWebSocket({ sendBehavior: "async" }),
      new MockWebSocket({ sendBehavior: "async" }),
    ];
    const writers = sockets.map(
      (socket) => new ConnectionWriter({ socket, aggregateTracker: aggregate })
    );

    const promises: Promise<void>[] = [];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 5; j++) {
        promises.push(writers[i]!.enqueue(makeFrame(j)));
      }
    }

    // Flush in interleaved order
    for (const socket of sockets) {
      socket.flushAll();
    }

    await Promise.all(promises);

    expect(aggregate.currentBytes).toBe(0);
    for (const writer of writers) {
      expect(writer.connectionPendingBytes).toBe(0);
    }
  });

  it("TEST-ACC-08: Physical backlog admission projection", async () => {
    const limit = 1000;
    const socket = new MockWebSocket({
      sendBehavior: "async",
      bufferedAmount: 950,
    });
    const writer = new ConnectionWriter({
      socket,
      limits: { physicalBacklogLimit: limit },
    });

    const frame = makeFrame(1);
    const opBytes = Buffer.byteLength(JSON.stringify(frame), "utf8"); // ~80 bytes

    // 950 + 0 + 80 = 1030 > 1000 limit
    await expect(writer.enqueue(frame)).rejects.toThrow(BackpressureError);

    expect(writer.connectionPendingBytes).toBe(0);
    expect(writer.queueLength).toBe(0);
  });

  it("TEST-ACC-09: Accounting phase exact-once behavior", () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const aggregate = new InMemoryAggregateTracker();
    const writer = new ConnectionWriter({ socket, aggregateTracker: aggregate });

    const op = writer.admit(makeFrame(1));
    const opBytes = op.byteLength;

    expect(aggregate.currentBytes).toBe(opBytes);

    // Release once
    writer.releaseAccounting(op);
    expect(op.accountingPhase).toBe("RELEASED");
    expect(aggregate.currentBytes).toBe(0);

    // Calling releaseAccounting a second time must be an idempotent no-op
    writer.releaseAccounting(op);
    expect(op.accountingPhase).toBe("RELEASED");
    expect(aggregate.currentBytes).toBe(0);

    // Calling settleOperation on already-released op is also safe
    writer.settleOperation(op);
    expect(op.sendPhase).toBe("SETTLED");
    expect(aggregate.currentBytes).toBe(0);
  });

  it("TEST-ACC-10: Failure-atomic admission and release", async () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const aggregate = new InMemoryAggregateTracker();
    const writer = new ConnectionWriter({ socket, aggregateTracker: aggregate });

    // Enqueue 3 frames
    const p1 = writer.enqueue(makeFrame(1));
    const p2 = writer.enqueue(makeFrame(2));
    const p3 = writer.enqueue(makeFrame(3));

    // Close the writer while operations are queued
    writer.close("Connection closed by test");

    // Queued operations must reject
    await expect(p2).rejects.toThrow(BackpressureError);
    await expect(p3).rejects.toThrow(BackpressureError);

    // Flush the one active physical in-flight operation
    socket.flushAll();
    await p1;

    // All accounting must return cleanly to zero
    expect(writer.connectionPendingBytes).toBe(0);
    expect(aggregate.currentBytes).toBe(0);
    expect(writer.queueLength).toBe(0);
  });

  // ==========================================================================
  // Writer Tests (TEST-WRT-01 to TEST-WRT-08)
  // ==========================================================================

  it("TEST-WRT-01: FIFO ordering", async () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const writer = new ConnectionWriter({ socket });

    const f1 = makeFrame(1);
    const f2 = makeFrame(2);
    const f3 = makeFrame(3);

    const p1 = writer.enqueue(f1);
    const p2 = writer.enqueue(f2);
    const p3 = writer.enqueue(f3);

    socket.flushOne();
    await p1;

    socket.flushOne();
    await p2;

    socket.flushOne();
    await p3;

    expect(socket.sentFrames).toEqual([
      JSON.stringify(f1),
      JSON.stringify(f2),
      JSON.stringify(f3),
    ]);
  });

  it("TEST-WRT-02: Single active send", async () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const writer = new ConnectionWriter({ socket });

    const p1 = writer.enqueue(makeFrame(1));
    const p2 = writer.enqueue(makeFrame(2));
    const p3 = writer.enqueue(makeFrame(3));

    // Only first send dispatched
    expect(socket.activeSends).toBe(1);
    expect(socket.maxConcurrentSends).toBe(1);

    socket.flushOne();
    await p1;

    // Second send dispatched
    expect(socket.activeSends).toBe(1);
    expect(socket.maxConcurrentSends).toBe(1);

    socket.flushOne();
    await p2;

    // Third send dispatched
    expect(socket.activeSends).toBe(1);
    expect(socket.maxConcurrentSends).toBe(1);

    socket.flushOne();
    await p3;

    expect(socket.activeSends).toBe(0);
    expect(socket.maxConcurrentSends).toBe(1);
  });

  it("TEST-WRT-03: Non-recursive callback/pump behavior", async () => {
    const socket = new MockWebSocket({ sendBehavior: "sync" });
    const writer = new ConnectionWriter({
      socket,
      limits: {
        maxConnectionOperations: 1500,
        maxConnectionPendingBytes: 10 * 1024 * 1024,
        dispatchBudget: 2000, // Process in one turn to stress call stack depth
      },
    });

    const totalOps = 1000;
    const promises: Promise<void>[] = [];

    // Enqueue 1,000 operations with synchronous callback
    for (let i = 0; i < totalOps; i++) {
      promises.push(writer.enqueue(makeFrame(i)));
    }

    await Promise.all(promises);

    expect(socket.sentFrames.length).toBe(totalOps);
    expect(writer.connectionPendingBytes).toBe(0);
    expect(writer.operationCount).toBe(0);
  });

  it("TEST-WRT-04: Synchronous send throw", async () => {
    const syncError = new Error("Kernel socket write error");
    const socket = new MockWebSocket({
      sendBehavior: "sync-throw",
      sendError: syncError,
    });
    const writer = new ConnectionWriter({ socket });

    const sendPromise = writer.enqueue(makeFrame(1));

    await expect(sendPromise).rejects.toThrow("Kernel socket write error");

    // Accounting must be released even though socket.send threw
    expect(writer.connectionPendingBytes).toBe(0);
    expect(writer.inFlightOperation).toBeNull();
  });

  it("TEST-WRT-05: Callback error", async () => {
    const cbError = new Error("Transport write failed in callback");
    const socket = new MockWebSocket({
      sendBehavior: "error",
      sendError: cbError,
    });
    const writer = new ConnectionWriter({ socket });

    const sendPromise = writer.enqueue(makeFrame(1));

    await expect(sendPromise).rejects.toThrow("Transport write failed in callback");

    expect(writer.connectionPendingBytes).toBe(0);
    expect(writer.inFlightOperation).toBeNull();
  });

  it("TEST-WRT-06: Callback-then-throw precedence", async () => {
    const throwError = new Error("Synchronous throw wins");
    const socket = new MockWebSocket({
      sendBehavior: "callback-then-throw",
      sendError: throwError,
    });
    const writer = new ConnectionWriter({ socket });

    const sendPromise = writer.enqueue(makeFrame(1));

    // Must reject with the synchronous throw error, NOT resolve from the synchronous callback!
    await expect(sendPromise).rejects.toThrow("Synchronous throw wins");

    expect(writer.connectionPendingBytes).toBe(0);
    expect(writer.inFlightOperation).toBeNull();
  });

  it("TEST-WRT-07: Dispatch budget yielding", async () => {
    const socket = new MockWebSocket({ sendBehavior: "async" });
    const writer = new ConnectionWriter({
      socket,
      limits: {
        dispatchBudget: 50,
        maxConnectionOperations: 100,
      },
    });

    const totalOps = 75;
    const promises: Promise<void>[] = [];

    // First op starts in-flight (async, not flushed yet)
    promises.push(writer.enqueue(makeFrame(0)));

    // Next 74 ops pile into writeQueue while op 0 is in-flight
    for (let i = 1; i < totalOps; i++) {
      promises.push(writer.enqueue(makeFrame(i)));
    }

    expect(writer.queueLength).toBe(74);

    // Switch socket to synchronous callbacks for subsequent dispatches
    socket.sendBehavior = "sync";

    // Flush op 0: this settles op 0 and wakes pump for queued ops
    socket.flushOne();

    // In this synchronous turn, op 0 settled (+1) and pump dispatched exactly 50 queued ops
    expect(socket.sentFrames.length).toBe(51);
    expect(writer.queueLength).toBe(24);

    // Allow setImmediate turn to execute
    await new Promise((resolve) => setImmediate(resolve));

    // Now all 75 have been dispatched
    expect(socket.sentFrames.length).toBe(75);
    expect(writer.queueLength).toBe(0);

    await Promise.all(promises);
  });

  it("TEST-WRT-08: Backpressure waiting and write timeout", async () => {
    vi.useFakeTimers();
    try {
      // Part A: Backpressure pause at dispatch time and subsequent resumption
      const socket = new MockWebSocket({ sendBehavior: "async" });
      const writer = new ConnectionWriter({
        socket,
        limits: {
          physicalBacklogLimit: 1_000_000,
          backpressureCheckIntervalMs: 50,
          writeTimeoutMs: 5_000,
        },
      });

      // Op 0 enters in-flight; Op 1 admitted and queued
      const p0 = writer.enqueue(makeFrame(0));
      const p1 = writer.enqueue(makeFrame(1));
      expect(writer.queueLength).toBe(1);

      // Socket physical buffer becomes congested before Op 1 is dispatched
      socket.bufferedAmount = 2_000_000;

      // Op 0 finishes physical send
      socket.flushOne();
      await p0;

      // Pump wakes up to dispatch Op 1, observes congestion, pauses, arms 50ms timer
      expect(socket.sentFrames.length).toBe(1); // Only Op 0 sent so far
      expect(writer.queueLength).toBe(1);
      expect(writer.hasActiveBackpressureTimer).toBe(true);

      // Advance 25ms: still waiting
      vi.advanceTimersByTime(25);
      expect(socket.sentFrames.length).toBe(1);

      // Clear congestion
      socket.bufferedAmount = 0;
      socket.sendBehavior = "sync";

      // Advance another 25ms (timer fires at 50ms)
      vi.advanceTimersByTime(25);
      expect(socket.sentFrames.length).toBe(2);
      expect(writer.queueLength).toBe(0);
      await p1;

      // Part B: Dispatched in-flight write timeout
      const hangingSocket = new MockWebSocket({ sendBehavior: "hang" });
      const failureSpy = vi.fn();
      const hangingWriter = new ConnectionWriter({
        socket: hangingSocket,
        limits: { writeTimeoutMs: 5_000 },
        onWriterFailure: failureSpy,
      });

      const hangPromise = hangingWriter.enqueue(makeFrame(2));
      expect(hangingSocket.sentFrames.length).toBe(1);
      expect(hangingWriter.inFlightOperation).not.toBeNull();

      // Advance 5,000ms to trigger write timeout
      vi.advanceTimersByTime(5_000);

      await expect(hangPromise).rejects.toThrow(
        "Write operation timed out after 5000ms"
      );
      expect(hangingWriter.isFailed).toBe(true);
      expect(hangingWriter.connectionPendingBytes).toBe(0);
      expect(failureSpy).toHaveBeenCalledTimes(1);

      // Part C: Queued head-of-line backpressure timeout
      const blockedSocket = new MockWebSocket({ sendBehavior: "async" });
      const blockedFailureSpy = vi.fn();
      const blockedWriter = new ConnectionWriter({
        socket: blockedSocket,
        limits: {
          physicalBacklogLimit: 1_000_000,
          backpressureCheckIntervalMs: 50,
          writeTimeoutMs: 5_000,
        },
        onWriterFailure: blockedFailureSpy,
      });

      const blockedP0 = blockedWriter.enqueue(makeFrame(10));
      const blockedP1 = blockedWriter.enqueue(makeFrame(11));

      // Congest physical socket
      blockedSocket.bufferedAmount = 2_000_000;

      // Complete P0 send
      blockedSocket.flushOne();
      await blockedP0;

      // P1 is now at head of queue, blocked by backpressure
      expect(blockedSocket.sentFrames.length).toBe(1);
      expect(blockedWriter.queueLength).toBe(1);

      // Advance 5,000ms while blocked
      vi.advanceTimersByTime(5_000);

      await expect(blockedP1).rejects.toThrow(
        "Write operation timed out waiting for transport backpressure after 5000ms"
      );
      expect(blockedWriter.isFailed).toBe(true);
      expect(blockedWriter.connectionPendingBytes).toBe(0);
      expect(blockedFailureSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
