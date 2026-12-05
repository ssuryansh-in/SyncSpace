import { describe, expect, it, vi } from "vitest";
import {
  HeartbeatSupervisor,
  SessionSupervisor,
} from "../../src/realtime/heartbeat-supervisor.js";
import { ConnectionLifecycle } from "../../src/realtime/connection-lifecycle.js";
import { ConnectionWriter } from "../../src/realtime/connection-writer.js";
import {
  type HeartbeatWebSocket,
  CloseCode,
} from "../../src/realtime/types.js";

// ============================================================================
// Test Mock Heartbeat WebSocket
// ============================================================================

interface MockHeartbeatSocketOptions {
  bufferedAmount?: number;
  readyState?: number;
  pingThrows?: boolean;
  pingError?: Error;
}

class MockHeartbeatWebSocket implements HeartbeatWebSocket {
  public bufferedAmount = 0;
  public readyState = 1; // 1 = OPEN, 2 = CLOSING, 3 = CLOSED
  public sentFrames: string[] = [];
  public pingCount = 0;
  public lastPingPayload: unknown = undefined;
  public terminateCallCount = 0;
  public closeCallCount = 0;
  public listeners: Record<string, Array<(...args: any[]) => void>> = {};
  public pingThrows = false;
  public pingError?: Error | undefined;
  public pingCallbackDelayMs = 0;

  constructor(options?: MockHeartbeatSocketOptions) {
    if (options?.bufferedAmount !== undefined)
      this.bufferedAmount = options.bufferedAmount;
    if (options?.readyState !== undefined)
      this.readyState = options.readyState;
    if (options?.pingThrows !== undefined)
      this.pingThrows = options.pingThrows;
    if (options?.pingError !== undefined)
      this.pingError = options.pingError;
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.sentFrames.push(data);
    if (cb) cb();
  }

  ping(data?: unknown, _mask?: boolean, cb?: (err?: Error) => void): void {
    this.pingCount++;
    this.lastPingPayload = data;
    if (this.pingThrows) {
      throw new Error("Mock ping threw synchronously");
    }
    if (cb) {
      if (this.pingCallbackDelayMs > 0) {
        setTimeout(() => cb(this.pingError), this.pingCallbackDelayMs);
      } else {
        cb(this.pingError);
      }
    }
  }

  close(_code?: number, _reason?: string): void {
    this.closeCallCount++;
    this.readyState = 2; // CLOSING
  }

  terminate(): void {
    this.terminateCallCount++;
  }

  on(event: string, listener: (...args: any[]) => void): this {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(listener);
    return this;
  }

  removeListener(event: string, listener: (...args: any[]) => void): this {
    if (!this.listeners[event]) return this;
    this.listeners[event] = this.listeners[event].filter((l) => l !== listener);
    return this;
  }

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

describe("Stage 3: Heartbeat & Session Supervision (Focused Refinement)", () => {
  // ==========================================================================
  // 1. Genuine Pong Correlation Tests
  // ==========================================================================

  it("advances liveness when matching pong correlation payload is received", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000, pongTimeoutMs: 10_000 },
      });

      expect(supervisor.state).toBe("IDLE");
      expect(socket.pingCount).toBe(0);

      // Advance 30s: ping should be dispatched with an 8-byte correlation payload
      vi.advanceTimersByTime(30_000);

      expect(socket.pingCount).toBe(1);
      expect(supervisor.state).toBe("AWAITING_PONG");
      expect(supervisor.hasActivePongTimeoutTimer).toBe(true);
      expect(supervisor.outstandingPayload).toBeInstanceOf(Buffer);
      expect(supervisor.outstandingPayload?.length).toBe(8);

      // Peer responds with exact matching pong payload
      socket.emit("pong", socket.lastPingPayload);

      // Successfully confirmed liveness!
      expect(supervisor.state).toBe("IDLE");
      expect(supervisor.hasActivePongTimeoutTimer).toBe(false);
      expect(supervisor.outstandingPayload).toBeNull();
      expect(supervisor.lastPongAt).not.toBeNull();

      // Next interval dispatches a new ping with sequence 2
      vi.advanceTimersByTime(30_000);
      expect(socket.pingCount).toBe(2);
      expect(supervisor.state).toBe("AWAITING_PONG");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not clear timeout when a mismatched pong payload is received", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000, pongTimeoutMs: 10_000 },
      });

      vi.advanceTimersByTime(30_000);
      expect(supervisor.state).toBe("AWAITING_PONG");

      // Peer emits a mismatched 8-byte pong
      const mismatchedPayload = Buffer.alloc(8);
      mismatchedPayload.writeBigUInt64BE(999999n);
      socket.emit("pong", mismatchedPayload);

      // Still awaiting pong! Mismatched pong must be ignored
      expect(supervisor.state).toBe("AWAITING_PONG");
      expect(supervisor.hasActivePongTimeoutTimer).toBe(true);

      // Advance timeout (10s): should terminate connection abruptly
      vi.advanceTimersByTime(10_000);
      expect(supervisor.state).toBe("STOPPED");
      expect(lifecycle.isTerminal).toBe(true);
      expect(socket.terminateCallCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not acknowledge a newer ping with a stale pong from an earlier sequence", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000, pongTimeoutMs: 10_000 },
      });

      // Ping 1
      vi.advanceTimersByTime(30_000);
      const ping1Payload = socket.lastPingPayload;
      // Complete ping 1
      socket.emit("pong", ping1Payload);
      expect(supervisor.state).toBe("IDLE");

      // Ping 2
      vi.advanceTimersByTime(30_000);
      expect(supervisor.state).toBe("AWAITING_PONG");
      expect(socket.pingCount).toBe(2);

      // Peer delayed pong from ping 1 arrives now
      socket.emit("pong", ping1Payload);

      // Stale pong must NOT satisfy Ping 2!
      expect(supervisor.state).toBe("AWAITING_PONG");
      expect(supervisor.hasActivePongTimeoutTimer).toBe(true);

      // Watchdog fires
      vi.advanceTimersByTime(10_000);
      expect(supervisor.state).toBe("STOPPED");
      expect(lifecycle.isTerminal).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("safely ignores unsolicited pongs while in IDLE state", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000, pongTimeoutMs: 10_000 },
      });

      expect(supervisor.state).toBe("IDLE");

      // Unsolicited pong received
      socket.emit("pong", Buffer.alloc(8));

      // Remains IDLE, no premature transitions or errors
      expect(supervisor.state).toBe("IDLE");
      expect(supervisor.hasActivePongTimeoutTimer).toBe(false);
      expect(socket.pingCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("safely ignores malformed pong payloads", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000, pongTimeoutMs: 10_000 },
      });

      vi.advanceTimersByTime(30_000);
      expect(supervisor.state).toBe("AWAITING_PONG");

      // Short payload (less than 8 bytes)
      socket.emit("pong", Buffer.from([1, 2, 3]));
      expect(supervisor.state).toBe("AWAITING_PONG");

      // Non-buffer or empty payload
      socket.emit("pong", undefined as any);
      expect(supervisor.state).toBe("AWAITING_PONG");

      // Still awaiting pong; times out normally
      vi.advanceTimersByTime(10_000);
      expect(supervisor.state).toBe("STOPPED");
      expect(lifecycle.isTerminal).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // ==========================================================================
  // 2. Terminal STOPPED State & Restart Safety
  // ==========================================================================

  it("enforces that STOPPED is strictly terminal and start() cannot revive supervision", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000 },
      });

      expect(supervisor.state).toBe("IDLE");
      supervisor.stop();
      expect(supervisor.state).toBe("STOPPED");
      expect(supervisor.isStopped).toBe(true);

      // Attempt to revive supervisor
      supervisor.start();

      // Must remain STOPPED! Zero resurrection
      expect(supervisor.state).toBe("STOPPED");
      expect(supervisor.isStopped).toBe(true);
      expect(supervisor.hasActiveHeartbeatTimer).toBe(false);

      // Advancing time yields zero pings
      vi.advanceTimersByTime(60_000);
      expect(socket.pingCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ensures repeated start() calls while running are idempotent with no duplicate timers or listeners", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        autoStart: false,
        limits: { heartbeatIntervalMs: 30_000 },
      });

      // Call start multiple times
      supervisor.start();
      supervisor.start();
      supervisor.start();

      expect(supervisor.state).toBe("IDLE");
      expect(socket.listeners["pong"]?.length).toBe(1);
      expect(supervisor.hasActiveHeartbeatTimer).toBe(true);

      vi.advanceTimersByTime(30_000);
      expect(socket.pingCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not attach socket listeners or timers when autoStart: false", () => {
    const socket = new MockHeartbeatWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const supervisor = new HeartbeatSupervisor({
      socket,
      lifecycle,
      autoStart: false,
    });

    expect(supervisor.state).toBe("IDLE");
    expect(supervisor.hasActiveHeartbeatTimer).toBe(false);
    expect(supervisor.hasActivePongTimeoutTimer).toBe(false);
    // Heartbeat supervisor has NOT attached its listeners yet
    expect(socket.listeners["pong"]).toBeUndefined();
    expect(socket.listeners["close"]?.length).toBe(1); // Only lifecycle's listener
    expect(socket.listeners["error"]?.length).toBe(1); // Only lifecycle's listener

    // Now start
    supervisor.start();
    expect(socket.listeners["pong"]?.length).toBe(1);
    expect(socket.listeners["close"]?.length).toBe(2);
    expect(socket.listeners["error"]?.length).toBe(2);
    expect(supervisor.hasActiveHeartbeatTimer).toBe(true);
  });

  it("produces a consistent STOPPED state when constructed against an already closing or terminal lifecycle", () => {
    const socket = new MockHeartbeatWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    lifecycle.markTerminal("Terminal test");

    const supervisor = new HeartbeatSupervisor({
      socket,
      lifecycle,
    });

    expect(supervisor.state).toBe("STOPPED");
    expect(supervisor.isStopped).toBe(true);
    expect(supervisor.hasActiveHeartbeatTimer).toBe(false);
    expect(socket.listeners["pong"]).toBeUndefined();

    // Calling start on it is a no-op
    supervisor.start();
    expect(supervisor.state).toBe("STOPPED");
  });

  // ==========================================================================
  // 3. Eager Lifecycle Observation & Cleanup
  // ==========================================================================

  it("eagerly and synchronously stops supervision when lifecycle initiates graceful close", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000 },
      });

      expect(supervisor.hasActiveHeartbeatTimer).toBe(true);
      expect(supervisor.state).toBe("IDLE");

      // Server graceful close initiates CLOSING state
      lifecycle.initiateGracefulClose(CloseCode.GOING_AWAY, "Maintenance");

      // IMMEDIATELY stopped without advancing timers!
      expect(supervisor.state).toBe("STOPPED");
      expect(supervisor.hasActiveHeartbeatTimer).toBe(false);
      expect(supervisor.hasActivePongTimeoutTimer).toBe(false);
      expect(socket.listeners["pong"]?.length ?? 0).toBe(0);

      // Advancing time dispatches zero pings
      vi.advanceTimersByTime(60_000);
      expect(socket.pingCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("eagerly and synchronously stops supervision when lifecycle marks terminal", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000, pongTimeoutMs: 10_000 },
      });

      vi.advanceTimersByTime(30_000);
      expect(supervisor.state).toBe("AWAITING_PONG");
      expect(supervisor.hasActivePongTimeoutTimer).toBe(true);

      // Lifecycle marked terminal abruptly
      lifecycle.markTerminal("Abrupt shutdown");

      // Watchdog timer immediately disarmed
      expect(supervisor.state).toBe("STOPPED");
      expect(supervisor.hasActivePongTimeoutTimer).toBe(false);
      expect(supervisor.hasActiveHeartbeatTimer).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ensures lifecycle teardown observer cleanup is idempotent", () => {
    const socket = new MockHeartbeatWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const supervisor = new HeartbeatSupervisor({ socket, lifecycle });

    supervisor.stop();
    supervisor.stop();

    // Trigger lifecycle close after supervisor was stopped
    expect(() =>
      lifecycle.initiateGracefulClose(CloseCode.GOING_AWAY, "Closing")
    ).not.toThrow();
    expect(supervisor.state).toBe("STOPPED");
  });

  // ==========================================================================
  // 4. Application-Level Ping Frame Separation
  // ==========================================================================

  it("ensures application-level ping cannot satisfy or clear RFC 6455 transport heartbeat", async () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        writer,
        limits: { heartbeatIntervalMs: 30_000, pongTimeoutMs: 10_000 },
      });

      // Dispatch transport ping
      vi.advanceTimersByTime(30_000);
      expect(supervisor.state).toBe("AWAITING_PONG");

      // Inbound application ping frame arrives from client
      await supervisor.handleClientPing(99999);

      // Pong JSON frame enqueued through writer
      expect(socket.sentFrames.length).toBe(1);
      expect(JSON.parse(socket.sentFrames[0]!)).toEqual({
        type: "pong",
        timestamp: 99999,
      });

      // BUT transport supervisor MUST STILL BE AWAITING_PONG!
      expect(supervisor.state).toBe("AWAITING_PONG");
      expect(supervisor.hasActivePongTimeoutTimer).toBe(true);

      // Advance 10s: transport watchdog still terminates because no matching RFC 6455 pong arrived
      vi.advanceTimersByTime(10_000);
      expect(supervisor.state).toBe("STOPPED");
      expect(lifecycle.isTerminal).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // ==========================================================================
  // 5. Existing Timeout, Callback Error & Throw Protections
  // ==========================================================================

  it("terminates connection abruptly on pong timeout", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000, pongTimeoutMs: 10_000 },
      });

      vi.advanceTimersByTime(30_000);
      expect(supervisor.state).toBe("AWAITING_PONG");

      vi.advanceTimersByTime(10_000);
      expect(supervisor.state).toBe("STOPPED");
      expect(lifecycle.isTerminal).toBe(true);
      expect(socket.terminateCallCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("safely ignores late matching pong after timeout has already fired", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket();
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000, pongTimeoutMs: 10_000 },
      });

      vi.advanceTimersByTime(40_000);
      expect(lifecycle.isTerminal).toBe(true);
      expect(supervisor.isStopped).toBe(true);

      // Late matching pong arrives
      socket.emit("pong", socket.lastPingPayload);

      // Remains stopped; zero resurrection
      expect(supervisor.state).toBe("STOPPED");
      expect(lifecycle.isTerminal).toBe(true);
      expect(supervisor.hasActiveHeartbeatTimer).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates connection abruptly on ping callback error", () => {
    vi.useFakeTimers();
    try {
      const pingError = new Error("Transport socket write failed");
      const socket = new MockHeartbeatWebSocket({ pingError });
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000 },
      });

      vi.advanceTimersByTime(30_000);

      expect(supervisor.state).toBe("STOPPED");
      expect(lifecycle.isTerminal).toBe(true);
      expect(socket.terminateCallCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates connection abruptly when socket.ping throws synchronously", () => {
    vi.useFakeTimers();
    try {
      const socket = new MockHeartbeatWebSocket({ pingThrows: true });
      const writer = new ConnectionWriter({ socket });
      const lifecycle = new ConnectionLifecycle({ socket, writer });
      const supervisor = new HeartbeatSupervisor({
        socket,
        lifecycle,
        limits: { heartbeatIntervalMs: 30_000 },
      });

      vi.advanceTimersByTime(30_000);

      expect(supervisor.state).toBe("STOPPED");
      expect(lifecycle.isTerminal).toBe(true);
      expect(socket.terminateCallCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops and cleans up timers on socket close event", () => {
    const socket = new MockHeartbeatWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const supervisor = new HeartbeatSupervisor({ socket, lifecycle });

    expect(supervisor.hasActiveHeartbeatTimer).toBe(true);

    socket.emit("close", 1000, Buffer.from(""));

    expect(supervisor.state).toBe("STOPPED");
    expect(supervisor.hasActiveHeartbeatTimer).toBe(false);
    expect(supervisor.hasActivePongTimeoutTimer).toBe(false);
  });

  it("stops and cleans up timers on socket error event", () => {
    const socket = new MockHeartbeatWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const supervisor = new HeartbeatSupervisor({ socket, lifecycle });

    expect(supervisor.hasActiveHeartbeatTimer).toBe(true);

    socket.emit("error", new Error("EPIPE"));

    expect(supervisor.state).toBe("STOPPED");
    expect(supervisor.hasActiveHeartbeatTimer).toBe(false);
    expect(lifecycle.isTerminal).toBe(true);
  });
});
