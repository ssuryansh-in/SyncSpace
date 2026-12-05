import { describe, expect, it, vi } from "vitest";
import {
  SubscriptionCoordinator,
  ConnectionLifecycle,
  ConnectionWriter,
  type DeliveryEngineLike,
  type LifecycleWebSocket,
  type WireProjectEvent,
  RealtimeErrorCode,
  RealtimeProtocolError,
  CloseCode,
} from "../../src/realtime/index.js";
import type { ProjectSubscriber, SubscribeProjectOptions, SubscribeProjectResult } from "../../src/services/delivery.js";
import type { ProjectEvent } from "../../src/db/schema/index.js";

// ============================================================================
// Test Utilities & Mocks
// ============================================================================

class MockWebSocket implements LifecycleWebSocket {
  public bufferedAmount = 0;
  public readyState = 1; // 1 = OPEN, 2 = CLOSING, 3 = CLOSED
  public sentFrames: string[] = [];
  public closeCallCount = 0;
  public terminateCallCount = 0;
  public listeners: Record<string, Array<(...args: any[]) => void>> = {};

  send(data: string, cb?: (err?: Error) => void): void {
    this.sentFrames.push(data);
    if (cb) cb();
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

class MockDeliveryEngine implements DeliveryEngineLike {
  public subscribers = new Map<string, ProjectSubscriber>();
  public currentSeqMap = new Map<string, number>();
  public receivedOptionsMap = new Map<string, SubscribeProjectOptions | undefined>();
  public subscribeProjectCallCount = 0;
  public unsubscribeProjectCallCount = 0;
  public subscribeDelayMs = 0;
  public shouldFailSubscribe = false;
  public failureError = new Error("Mock DeliveryEngine database error");
  public onSubscribeHook?: (projectId: string, subscriber: ProjectSubscriber) => Promise<void> | void;

  async subscribeProject(
    projectId: string,
    subscriber: ProjectSubscriber,
    options?: SubscribeProjectOptions
  ): Promise<SubscribeProjectResult> {
    this.subscribeProjectCallCount++;
    this.receivedOptionsMap.set(projectId, options);

    if (this.shouldFailSubscribe) {
      throw this.failureError;
    }

    this.subscribers.set(projectId, subscriber);

    if (this.onSubscribeHook) {
      await this.onSubscribeHook(projectId, subscriber);
    }

    if (this.subscribeDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.subscribeDelayMs));
    }

    const currentSeq = this.currentSeqMap.get(projectId) ?? 100;
    return { currentSeq };
  }

  unsubscribeProject(projectId: string, subscriberId: string): void {
    this.unsubscribeProjectCallCount++;
    const sub = this.subscribers.get(projectId);
    if (sub && sub.id === subscriberId) {
      this.subscribers.delete(projectId);
    }
  }

  async emitEvent(projectId: string, event: ProjectEvent): Promise<void> {
    const sub = this.subscribers.get(projectId);
    if (sub) {
      await sub.send(event);
    }
  }

  evict(projectId: string): void {
    const sub = this.subscribers.get(projectId);
    if (sub) {
      this.subscribers.delete(projectId);
      sub.close();
    }
  }
}

function createMockEvent(projectId: string, seq: number): ProjectEvent {
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    projectId,
    seq,
    actorId: "00000000-0000-4000-8000-000000000001",
    eventType: "task.created",
    entityType: "task",
    entityId: "00000000-0000-4000-8000-000000000002",
    payload: { title: `Task ${seq}` },
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

const PROJ_A = "11111111-1111-4111-8111-111111111111";
const PROJ_B = "22222222-2222-4222-8222-222222222222";
const PROJ_C = "33333333-3333-4333-8333-333333333333";

describe("Stage 4: Subscriptions & DeliveryEngine Multiplexing", () => {
  // ==========================================================================
  // 1. Subscription & Acknowledgement Basics
  // ==========================================================================

  it("successfully subscribes and sends ServerSubscribedFrame with correct currentSeq", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    engine.currentSeqMap.set(PROJ_A, 55);

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    const ack = await coordinator.subscribe({
      action: "subscribe",
      projectId: PROJ_A,
    });

    expect(ack).toEqual({
      type: "subscribed",
      projectId: PROJ_A,
      currentSeq: 55,
    });

    expect(coordinator.isSubscribed(PROJ_A)).toBe(true);
    expect(coordinator.activeSubscriptionCount).toBe(1);
    expect(coordinator.activeSubscriptions).toEqual([PROJ_A]);

    // Check wire frame sent through ConnectionWriter
    expect(socket.sentFrames.length).toBe(1);
    expect(JSON.parse(socket.sentFrames[0]!)).toEqual({
      type: "subscribed",
      projectId: PROJ_A,
      currentSeq: 55,
    });
  });

  it("passes optional fromSeq to DeliveryEngine", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await coordinator.subscribe({
      action: "subscribe",
      projectId: PROJ_A,
      fromSeq: 12,
    });

    expect(engine.receivedOptionsMap.get(PROJ_A)).toEqual({ fromSeq: 12 });
  });

  // ==========================================================================
  // 2. Validation & Cursor Protections
  // ==========================================================================

  it("rejects invalid cursor (negative or unsafe integer)", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    // Negative cursor
    await expect(
      coordinator.subscribe({
        action: "subscribe",
        projectId: PROJ_A,
        fromSeq: -1,
      })
    ).rejects.toThrow(RealtimeProtocolError);

    // Unsafe integer (> MAX_SAFE_INTEGER)
    await expect(
      coordinator.subscribe({
        action: "subscribe",
        projectId: PROJ_A,
        fromSeq: Number.MAX_SAFE_INTEGER + 1,
      })
    ).rejects.toThrow(RealtimeProtocolError);

    // Non-integer
    await expect(
      coordinator.subscribe({
        action: "subscribe",
        projectId: PROJ_A,
        fromSeq: 12.34,
      })
    ).rejects.toThrow(RealtimeProtocolError);
  });

  it("rejects malformed project ID", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await expect(
      coordinator.subscribe({
        action: "subscribe",
        projectId: "not-a-valid-uuid",
      })
    ).rejects.toThrow(RealtimeProtocolError);
  });

  // ==========================================================================
  // 3. Duplicate Subscription & Concurrency
  // ==========================================================================

  it("handles duplicate subscribe request by reusing active subscription without second engine registration", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    engine.currentSeqMap.set(PROJ_A, 100);

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    const ack1 = await coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });
    expect(engine.subscribeProjectCallCount).toBe(1);

    // Second duplicate subscribe
    const ack2 = await coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });
    expect(engine.subscribeProjectCallCount).toBe(1); // Zero duplicate calls!
    expect(ack2).toEqual(ack1);
    expect(coordinator.activeSubscriptionCount).toBe(1);
  });

  it("coalesces concurrent duplicate subscribe calls to a single DeliveryEngine registration", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    engine.subscribeDelayMs = 20;

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    // Fire 3 concurrent subscribe requests for the same project
    const [res1, res2, res3] = await Promise.all([
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_A }),
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_A }),
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_A }),
    ]);

    expect(engine.subscribeProjectCallCount).toBe(1);
    expect(res1.currentSeq).toBe(100);
    expect(res2.currentSeq).toBe(100);
    expect(res3.currentSeq).toBe(100);
    expect(coordinator.activeSubscriptionCount).toBe(1);
  });

  it("manages independent subscriptions to different projects concurrently", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    engine.currentSeqMap.set(PROJ_A, 10);
    engine.currentSeqMap.set(PROJ_B, 20);

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    const [ackA, ackB] = await Promise.all([
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_A }),
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_B }),
    ]);

    expect(engine.subscribeProjectCallCount).toBe(2);
    expect(ackA.currentSeq).toBe(10);
    expect(ackB.currentSeq).toBe(20);
    expect(coordinator.activeSubscriptionCount).toBe(2);
    expect(coordinator.isSubscribed(PROJ_A)).toBe(true);
    expect(coordinator.isSubscribed(PROJ_B)).toBe(true);
  });

  // ==========================================================================
  // 4. Resource Bounds: Subscription Limit
  // ==========================================================================

  it("enforces maximum subscriptions per connection (20) and rejects excess requests", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
      limits: { maxSubscriptionsPerConnection: 3 }, // low limit for testing
    });

    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });
    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_B });
    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_C });

    expect(coordinator.activeSubscriptionCount).toBe(3);

    // 4th subscribe exceeds limit of 3
    const PROJ_D = "44444444-4444-4444-8444-444444444444";
    await expect(
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_D })
    ).rejects.toThrow(RealtimeProtocolError);

    expect(coordinator.activeSubscriptionCount).toBe(3);
    expect(coordinator.isSubscribed(PROJ_D)).toBe(false);
  });

  // ==========================================================================
  // 5. Unsubscribe & Idempotency
  // ==========================================================================

  it("unsubscribes active project and unregisters from DeliveryEngine", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });
    expect(coordinator.isSubscribed(PROJ_A)).toBe(true);

    const unsubAck = await coordinator.unsubscribe({
      action: "unsubscribe",
      projectId: PROJ_A,
    });

    expect(unsubAck).toEqual({
      type: "unsubscribed",
      projectId: PROJ_A,
    });

    expect(coordinator.isSubscribed(PROJ_A)).toBe(false);
    expect(coordinator.activeSubscriptionCount).toBe(0);
    expect(engine.unsubscribeProjectCallCount).toBe(1);
  });

  it("is completely idempotent on repeated unsubscribe calls", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    // Unsubscribe non-existent project
    const res1 = await coordinator.unsubscribe({ action: "unsubscribe", projectId: PROJ_A });
    expect(res1.type).toBe("unsubscribed");

    // Second call
    const res2 = await coordinator.unsubscribe({ action: "unsubscribe", projectId: PROJ_A });
    expect(res2.type).toBe("unsubscribed");
  });

  // ==========================================================================
  // 6. Initialization Buffering & Ordering
  // ==========================================================================

  it("buffers events received during subscription initialization and flushes them in order after subscribed ACK", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    engine.subscribeDelayMs = 30;

    // Hook: when subscribe is called, simulate DeliveryEngine emitting events before subscribe resolves
    engine.onSubscribeHook = async (projectId, sub) => {
      // Simulate live drain during registration
      await sub.send(createMockEvent(projectId, 101));
      await sub.send(createMockEvent(projectId, 102));
    };

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });

    // Sent frames should be strictly in order:
    // 1: subscribed ACK (seq 100)
    // 2: event 101
    // 3: event 102
    expect(socket.sentFrames.length).toBe(3);

    const frame0 = JSON.parse(socket.sentFrames[0]!);
    expect(frame0.type).toBe("subscribed");
    expect(frame0.currentSeq).toBe(100);

    const frame1 = JSON.parse(socket.sentFrames[1]!);
    expect(frame1.type).toBe("event");
    expect(frame1.event.seq).toBe(101);

    const frame2 = JSON.parse(socket.sentFrames[2]!);
    expect(frame2.type).toBe("event");
    expect(frame2.event.seq).toBe(102);
  });

  it("enforces initialization buffer bounds and drops subscription on overflow", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    engine.onSubscribeHook = async (projectId, sub) => {
      // Send 5 events during initialization when max is 3
      for (let i = 1; i <= 5; i++) {
        await sub.send(createMockEvent(projectId, i));
      }
    };

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
      limits: { maxInitializationBufferSize: 3 },
    });

    await expect(
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_A })
    ).rejects.toThrow(RealtimeProtocolError);

    // Due to buffer overflow, subscription was automatically dropped
    expect(coordinator.isSubscribed(PROJ_A)).toBe(false);
  });

  // ==========================================================================
  // 7. Registration Failures & Cleanup
  // ==========================================================================

  it("cleans up state and leaves zero phantom subscriptions when DeliveryEngine registration fails", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    engine.shouldFailSubscribe = true;

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await expect(
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_A })
    ).rejects.toThrow("Mock DeliveryEngine database error");

    expect(coordinator.activeSubscriptionCount).toBe(0);
    expect(coordinator.isSubscribed(PROJ_A)).toBe(false);
  });

  it("unsubscribes from DeliveryEngine if unsubscribe is called while subscription is initializing", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    engine.subscribeDelayMs = 40;

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    const subPromise = coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });

    // Call unsubscribe while subPromise is still awaiting DeliveryEngine
    await coordinator.unsubscribe({ action: "unsubscribe", projectId: PROJ_A });

    // subPromise must reject because it was cancelled
    await expect(subPromise).rejects.toThrow(RealtimeProtocolError);

    // DeliveryEngine must be cleaned up
    expect(engine.unsubscribeProjectCallCount).toBe(1);
    expect(coordinator.isSubscribed(PROJ_A)).toBe(false);
    expect(coordinator.activeSubscriptionCount).toBe(0);
  });

  // ==========================================================================
  // 8. Lifecycle Teardown Integration
  // ==========================================================================

  it("synchronously unsubscribes all projects from DeliveryEngine when lifecycle marks terminal", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });
    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_B });
    expect(coordinator.activeSubscriptionCount).toBe(2);

    // Lifecycle triggers terminal
    lifecycle.markTerminal("Client disconnect");

    expect(coordinator.isStopped).toBe(true);
    expect(coordinator.activeSubscriptionCount).toBe(0);
    expect(engine.unsubscribeProjectCallCount).toBe(2);

    // Further subscriptions must reject
    await expect(
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_C })
    ).rejects.toThrow(RealtimeProtocolError);
  });

  it("stops in-flight subscriptions and unregisters them if connection tears down during initialization", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    engine.subscribeDelayMs = 50;

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    const subPromise = coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });

    // Lifecycle initiates graceful close
    lifecycle.initiateGracefulClose(CloseCode.GOING_AWAY, "Server closing");

    await expect(subPromise).rejects.toThrow(RealtimeProtocolError);
    expect(engine.unsubscribeProjectCallCount).toBe(1);
    expect(coordinator.activeSubscriptionCount).toBe(0);
  });

  // ==========================================================================
  // 9. Event Routing & Serialization
  // ==========================================================================

  it("routes events with canonical wire serialization and strictly ignores events after unsubscribe", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });

    // Emit live event
    await engine.emitEvent(PROJ_A, createMockEvent(PROJ_A, 101));

    expect(socket.sentFrames.length).toBe(2); // [0] = subscribed, [1] = event 101
    const eventFrame = JSON.parse(socket.sentFrames[1]!);
    expect(eventFrame.type).toBe("event");
    expect(eventFrame.event.seq).toBe(101);
    expect(eventFrame.event.createdAt).toBe("2026-01-01T00:00:00.000Z"); // ISO string

    // Now unsubscribe
    await coordinator.unsubscribe({ action: "unsubscribe", projectId: PROJ_A });

    // Emit event after unsubscribe: must be ignored and not sent!
    await engine.emitEvent(PROJ_A, createMockEvent(PROJ_A, 102));

    expect(socket.sentFrames.length).toBe(3); // [0] = sub, [1] = event, [2] = unsub
  });

  it("handles DeliveryEngine eviction by removing subscription and emitting unsubscribed frame", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });
    expect(coordinator.isSubscribed(PROJ_A)).toBe(true);

    // Engine evicts subscriber (e.g. workspace member removal in DB)
    engine.evict(PROJ_A);

    expect(coordinator.isSubscribed(PROJ_A)).toBe(false);
    expect(coordinator.activeSubscriptionCount).toBe(0);

    // Sent frames: [0] = subscribed, [1] = unsubscribed
    expect(socket.sentFrames.length).toBe(2);
    expect(JSON.parse(socket.sentFrames[1]!)).toEqual({
      type: "unsubscribed",
      projectId: PROJ_A,
    });
  });

  it("escalates to lifecycle abrupt termination on writer backpressure admission failure", async () => {
    const socket = new MockWebSocket();
    // Configure writer with physicalBacklogLimit = 500 so setting socket.bufferedAmount = 1000 causes BackpressureError
    const writer = new ConnectionWriter({
      socket,
      limits: { physicalBacklogLimit: 500 },
    });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });

    // Cause writer congestion by setting bufferedAmount exceeding physicalBacklogLimit (500)
    socket.bufferedAmount = 1_000;

    // Emit live event: validateAdmission will throw BackpressureError immediately
    await engine.emitEvent(PROJ_A, createMockEvent(PROJ_A, 101));

    // Lifecycle must escalate to terminateAbrupt to prevent unbounded buffering on slow consumer
    expect(lifecycle.isTerminal).toBe(true);
    expect(socket.terminateCallCount).toBeGreaterThanOrEqual(1);
    expect(coordinator.isStopped).toBe(true);
  });

  // ==========================================================================
  // 10. Refinement Regression Tests: Rollback, Ordering & Capacity Concurrency
  // ==========================================================================

  it("Scenario A: rolls back DeliveryEngine registration when ACK enqueue fails", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    const enqueueError = new Error("Mock writer network write failure on ACK");
    vi.spyOn(writer, "enqueue").mockImplementation(async (frame: any) => {
      if (frame.type === "subscribed") {
        throw enqueueError;
      }
    });

    await expect(
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_A })
    ).rejects.toThrow(enqueueError);

    // Verify DeliveryEngine rollback occurred
    expect(engine.subscribeProjectCallCount).toBe(1);
    expect(engine.unsubscribeProjectCallCount).toBe(1);
    expect(engine.subscribers.has(PROJ_A)).toBe(false);

    // Verify coordinator internal tracking was completely deleted
    expect(coordinator.isSubscribed(PROJ_A)).toBe(false);
    expect(coordinator.activeSubscriptionCount).toBe(0);
    expect(coordinator.activeSubscriptions).toEqual([]);
  });

  it("Scenario B: guarantees strict FIFO ordering and maintains INITIALIZING state during ACK and buffer drain", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    let resolveAckEnqueue!: () => void;
    const ackEnqueueDeferred = new Promise<void>((resolve) => {
      resolveAckEnqueue = resolve;
    });

    const origEnqueue = writer.enqueue.bind(writer);
    let firstEventEnqueued = false;

    vi.spyOn(writer, "enqueue").mockImplementation(async (frame: any) => {
      if (frame.type === "subscribed") {
        // Hold ACK enqueue until we verify state and emit live events while in INITIALIZING state
        await ackEnqueueDeferred;
        return origEnqueue(frame);
      }
      if (frame.type === "event" && frame.event.seq === 101 && !firstEventEnqueued) {
        firstEventEnqueued = true;
        // Inject an event during buffer flush loop while subRecord.state is still INITIALIZING
        await engine.emitEvent(PROJ_A, createMockEvent(PROJ_A, 103));
        return origEnqueue(frame);
      }
      return origEnqueue(frame);
    });

    // When subscribeProject runs, emit events before ACK resolves
    engine.onSubscribeHook = async (projectId, sub) => {
      await sub.send(createMockEvent(projectId, 101));
      await sub.send(createMockEvent(projectId, 102));
    };

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    const subPromise = coordinator.subscribe({ action: "subscribe", projectId: PROJ_A });

    // Ensure coordinator has started registration and is holding on ACK enqueue
    await new Promise((r) => setTimeout(r, 15));

    // While ACK is held, coordinator must report subscription is not yet ACTIVE
    expect(coordinator.isSubscribed(PROJ_A)).toBe(false);

    // Now resolve ACK enqueue to let buffer drain commence
    resolveAckEnqueue();

    const ack = await subPromise;
    expect(ack.type).toBe("subscribed");

    // Subscription is now fully ACTIVE
    expect(coordinator.isSubscribed(PROJ_A)).toBe(true);

    // Sent frames must be strictly in FIFO order:
    // 0: subscribed ACK (seq 100)
    // 1: event 101
    // 2: event 102
    // 3: event 103 (which was injected during the buffer drain loop and safely drained without leapfrogging!)
    expect(socket.sentFrames.length).toBe(4);

    const frame0 = JSON.parse(socket.sentFrames[0]!);
    expect(frame0.type).toBe("subscribed");
    expect(frame0.currentSeq).toBe(100);

    const frame1 = JSON.parse(socket.sentFrames[1]!);
    expect(frame1.type).toBe("event");
    expect(frame1.event.seq).toBe(101);

    const frame2 = JSON.parse(socket.sentFrames[2]!);
    expect(frame2.type).toBe("event");
    expect(frame2.event.seq).toBe(102);

    const frame3 = JSON.parse(socket.sentFrames[3]!);
    expect(frame3.type).toBe("event");
    expect(frame3.event.seq).toBe(103);
  });

  it("Scenario C: prevents double-counting capacity across concurrent in-flight and active subscriptions", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();
    engine.subscribeDelayMs = 20;

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
      limits: { maxSubscriptionsPerConnection: 20 },
    });

    // Create 20 distinct project IDs
    const projectIds = Array.from({ length: 20 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`
    );

    // Concurrently initiate all 20 subscriptions
    // If double-counting bug existed, the 11th-20th concurrent subscription would have failed
    const results = await Promise.all(
      projectIds.map((projectId) => coordinator.subscribe({ action: "subscribe", projectId }))
    );

    expect(results.length).toBe(20);
    expect(coordinator.activeSubscriptionCount).toBe(20);

    // Attempting a 21st project must fail with SUBSCRIPTION_LIMIT_EXCEEDED
    const proj21 = "00000000-0000-4000-8000-000000000021";
    await expect(
      coordinator.subscribe({ action: "subscribe", projectId: proj21 })
    ).rejects.toThrow(RealtimeProtocolError);

    // Unsubscribing one project releases capacity
    await coordinator.unsubscribe({ action: "unsubscribe", projectId: projectIds[0]! });
    expect(coordinator.activeSubscriptionCount).toBe(19);

    // Now subscribing to the 21st project succeeds
    const res21 = await coordinator.subscribe({ action: "subscribe", projectId: proj21 });
    expect(res21.type).toBe("subscribed");
    expect(coordinator.activeSubscriptionCount).toBe(20);

    // Test that failed in-flight subscriptions release capacity properly
    const smallCoordinator = new SubscriptionCoordinator({
      connectionId: "conn-2",
      userId: "user-2",
      writer,
      lifecycle,
      deliveryEngine: engine,
      limits: { maxSubscriptionsPerConnection: 1 },
    });

    engine.shouldFailSubscribe = true;
    const failProj = "00000000-0000-4000-8000-000000000099";
    await expect(
      smallCoordinator.subscribe({ action: "subscribe", projectId: failProj })
    ).rejects.toThrow();

    // Now that failed in-flight released capacity, a subsequent valid subscribe must succeed
    engine.shouldFailSubscribe = false;
    const successProj = "00000000-0000-4000-8000-000000000100";
    const successRes = await smallCoordinator.subscribe({ action: "subscribe", projectId: successProj });
    expect(successRes.type).toBe("subscribed");
    expect(smallCoordinator.activeSubscriptionCount).toBe(1);
  });

  it("Scenario D: rolls back DeliveryEngine registration and state when buffer flush enqueue fails", async () => {
    const socket = new MockWebSocket();
    const writer = new ConnectionWriter({ socket });
    const lifecycle = new ConnectionLifecycle({ socket, writer });
    const engine = new MockDeliveryEngine();

    // Emit event during subscribeProject so it enters initializationBuffer
    engine.onSubscribeHook = async (projectId, sub) => {
      await sub.send(createMockEvent(projectId, 101));
    };

    const flushError = new Error("Mock writer network write failure during buffer flush");
    const origEnqueue = writer.enqueue.bind(writer);

    vi.spyOn(writer, "enqueue").mockImplementation(async (frame: any) => {
      if (frame.type === "subscribed") {
        return origEnqueue(frame);
      }
      if (frame.type === "event") {
        throw flushError;
      }
      return origEnqueue(frame);
    });

    const coordinator = new SubscriptionCoordinator({
      connectionId: "conn-1",
      userId: "user-1",
      writer,
      lifecycle,
      deliveryEngine: engine,
    });

    await expect(
      coordinator.subscribe({ action: "subscribe", projectId: PROJ_A })
    ).rejects.toThrow(flushError);

    // Verify DeliveryEngine rollback occurred
    expect(engine.subscribeProjectCallCount).toBe(1);
    expect(engine.unsubscribeProjectCallCount).toBe(1);
    expect(engine.subscribers.has(PROJ_A)).toBe(false);

    // Verify coordinator internal tracking was completely deleted
    expect(coordinator.isSubscribed(PROJ_A)).toBe(false);
    expect(coordinator.activeSubscriptionCount).toBe(0);
    expect(coordinator.activeSubscriptions).toEqual([]);
  });
});
