import {
  type ActiveSubscription,
  type ClientSubscribeFrame,
  type ClientUnsubscribeFrame,
  type DeliveryEngineLike,
  type ServerSubscribedFrame,
  type ServerUnsubscribedFrame,
  type SubscriptionCoordinatorOptions,
  type SubscriptionLimits,
  type SubscriptionState,
  type WireProjectEvent,
  SUBSCRIPTION_DEFAULTS,
  serializeProjectEvent,
} from "./types.js";
import { ClientSubscribeSchema, ClientUnsubscribeSchema } from "./schemas.js";
import {
  BackpressureError,
  RealtimeErrorCode,
  RealtimeProtocolError,
} from "./errors.js";
import type { ConnectionLifecycle } from "./connection-lifecycle.js";
import type { ConnectionWriter } from "./connection-writer.js";
import type { ProjectEvent } from "../db/schema/index.js";
import type { ProjectSubscriber } from "../services/delivery.js";

// ============================================================================
// Internal In-Flight Subscription Record
// ============================================================================

interface InFlightSubscription {
  readonly projectId: string;
  readonly subscriberId: string;
  readonly promise: Promise<ServerSubscribedFrame>;
  isCancelled: boolean;
  cancellationError?: Error | undefined;
}

// ============================================================================
// SubscriptionCoordinator Implementation
// ============================================================================

/**
 * Transport-agnostic subscription coordinator for a single connection.
 * Manages multiple project subscriptions (up to 20), integrates with DeliveryEngine,
 * routes canonical wire events through ConnectionWriter, buffers events during initialization,
 * and ensures race-safe teardown with Stage 2 ConnectionLifecycle.
 */
export class SubscriptionCoordinator {
  public readonly connectionId: string;
  public readonly userId: string;
  public readonly workspaceId?: string | undefined;
  public readonly writer: ConnectionWriter;
  public readonly lifecycle: ConnectionLifecycle;
  public readonly deliveryEngine: DeliveryEngineLike;
  public readonly limits: Required<SubscriptionLimits>;

  private readonly resolveWorkspaceId?:
    | ((projectId: string) => Promise<string | null>)
    | undefined;
  private readonly _onDiagnostic?:
    | ((context: string, error: unknown) => void)
    | undefined;

  // Active subscriptions by projectId
  private readonly _subscriptions = new Map<string, ActiveSubscription>();

  // In-flight subscriptions by projectId to coalesce concurrent subscribe calls
  private readonly _inFlightSubscriptions = new Map<string, InFlightSubscription>();

  // Monotonic local subscriber ID counter
  private _subSeq = 0;

  private _isStopped = false;
  private _unsubscribeLifecycle: (() => void) | null = null;

  constructor(options: SubscriptionCoordinatorOptions) {
    this.connectionId = options.connectionId;
    this.userId = options.userId;
    this.workspaceId = options.workspaceId;
    this.writer = options.writer;
    this.lifecycle = options.lifecycle;
    this.deliveryEngine = options.deliveryEngine;
    this.resolveWorkspaceId = options.resolveWorkspaceId;
    this._onDiagnostic = options.onDiagnostic;

    this.limits = {
      maxSubscriptionsPerConnection:
        options.limits?.maxSubscriptionsPerConnection ??
        SUBSCRIPTION_DEFAULTS.MAX_SUBSCRIPTIONS_PER_CONNECTION,
      maxInitializationBufferSize:
        options.limits?.maxInitializationBufferSize ??
        SUBSCRIPTION_DEFAULTS.MAX_INITIALIZATION_BUFFER_SIZE,
    };

    // Attach eager lifecycle teardown observer
    this.attachLifecycleObserver();

    // If constructed against an already closing or terminal lifecycle, immediately stop
    if (this.lifecycle.isTerminal || this.lifecycle.isClosing) {
      this.teardown("Connection constructed in non-open state");
    }
  }

  // --------------------------------------------------------------------------
  // Observable State & Getters
  // --------------------------------------------------------------------------

  get isStopped(): boolean {
    return this._isStopped;
  }

  get activeSubscriptionCount(): number {
    return this._subscriptions.size;
  }

  get activeSubscriptions(): string[] {
    return Array.from(this._subscriptions.keys());
  }

  public isSubscribed(projectId: string): boolean {
    const sub = this._subscriptions.get(projectId);
    return sub !== undefined && sub.state === "ACTIVE";
  }

  public getSubscription(projectId: string): ActiveSubscription | undefined {
    return this._subscriptions.get(projectId);
  }

  // --------------------------------------------------------------------------
  // Lifecycle Observer Integration
  // --------------------------------------------------------------------------

  private attachLifecycleObserver(): void {
    if (this._unsubscribeLifecycle) return;
    try {
      this._unsubscribeLifecycle = this.lifecycle.onTeardown((reason) => {
        this.teardown(reason);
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
  // Subscribe
  // --------------------------------------------------------------------------

  /**
   * Subscribes to a project event stream.
   * Validates request against ClientSubscribeSchema, checks distinct limits, coalesces concurrent
   * duplicate requests, registers with DeliveryEngine, buffers events during initialization,
   * enqueues ServerSubscribedFrame first, flushes buffered events in FIFO order, transitions to ACTIVE,
   * and returns acknowledgement. On failure, rolls back DeliveryEngine registration safely.
   */
  public async subscribe(
    request: ClientSubscribeFrame | unknown
  ): Promise<ServerSubscribedFrame> {
    if (this._isStopped || !this.lifecycle.isOpen) {
      throw new RealtimeProtocolError(
        RealtimeErrorCode.FORBIDDEN,
        "Cannot subscribe: connection is closing or terminal"
      );
    }

    // 1. Normalize & Validate Request Schema
    const frame =
      typeof request === "object" && request !== null && !("action" in request)
        ? { action: "subscribe", ...request }
        : request;

    const parseResult = ClientSubscribeSchema.safeParse(frame);
    if (!parseResult.success) {
      throw new RealtimeProtocolError(
        RealtimeErrorCode.INVALID_FRAME,
        parseResult.error.issues[0]?.message ?? "Invalid subscribe frame",
        parseResult.error.format()
      );
    }

    const { projectId, fromSeq } = parseResult.data;

    // 2. Deterministic Duplicate Handling: Active Subscription
    const existing = this._subscriptions.get(projectId);
    if (existing && existing.state === "ACTIVE") {
      const ackFrame: ServerSubscribedFrame = {
        type: "subscribed",
        projectId,
        currentSeq: existing.currentSeq,
      };
      await this.writer.enqueue(ackFrame);
      return ackFrame;
    }

    // 3. Deterministic Concurrent Duplicate Handling: In-Flight Subscription
    const existingInFlight = this._inFlightSubscriptions.get(projectId);
    if (existingInFlight && !existingInFlight.isCancelled) {
      return existingInFlight.promise;
    }

    // 4. Resource Bounds Check: Max Subscriptions Per Connection (Distinct Project Keys)
    const distinctProjects = new Set<string>();
    for (const pid of this._subscriptions.keys()) {
      distinctProjects.add(pid);
    }
    for (const [pid, inFlight] of this._inFlightSubscriptions.entries()) {
      if (!inFlight.isCancelled) {
        distinctProjects.add(pid);
      }
    }
    if (distinctProjects.size >= this.limits.maxSubscriptionsPerConnection) {
      throw new RealtimeProtocolError(
        RealtimeErrorCode.SUBSCRIPTION_LIMIT_EXCEEDED,
        `Maximum subscriptions per connection exceeded (${this.limits.maxSubscriptionsPerConnection})`
      );
    }

    // 5. Generate collision-safe subscriber ID synchronously
    const subId = `sub-${this.connectionId}-${projectId}-${++this._subSeq}`;

    // 6. Set up in-flight promise and register in map SYNCHRONOUSLY before any async work
    let resolvePromise!: (val: ServerSubscribedFrame) => void;
    let rejectPromise!: (err: unknown) => void;
    const promise = new Promise<ServerSubscribedFrame>((res, rej) => {
      resolvePromise = res;
      rejectPromise = rej;
    });

    const inFlightRecord: InFlightSubscription = {
      projectId,
      subscriberId: subId,
      promise,
      isCancelled: false,
    };
    this._inFlightSubscriptions.set(projectId, inFlightRecord);

    // 7. Execute subscription workflow with rollback safety
    void (async () => {
      let subRecord: ActiveSubscription | null = null;
      let engineRegistered = false;
      try {
        const wsId = await this.getWorkspaceId(projectId);

        subRecord = {
          id: subId,
          projectId,
          workspaceId: wsId,
          state: "INITIALIZING",
          currentSeq: 0,
          initializationBuffer: [],
          createdAt: Date.now(),
        };
        this._subscriptions.set(projectId, subRecord);

        const projectSubscriber: ProjectSubscriber = {
          id: subId,
          userId: this.userId,
          workspaceId: wsId,
          send: async (event: ProjectEvent) => {
            await this.routeEvent(projectId, subId, event);
          },
          close: () => {
            this.handleEngineClose(projectId, subId);
          },
        };

        // Register with DeliveryEngine
        const engineResult = await this.deliveryEngine.subscribeProject(
          projectId,
          projectSubscriber,
          fromSeq !== undefined ? { fromSeq } : {}
        );
        engineRegistered = true;

        // Check cancellation during asynchronous DB/engine registration
        if (
          inFlightRecord.isCancelled ||
          this._isStopped ||
          !this.lifecycle.isOpen ||
          (subRecord.state as SubscriptionState) === "CLOSED"
        ) {
          throw (
            inFlightRecord.cancellationError ??
            new RealtimeProtocolError(
              RealtimeErrorCode.FORBIDDEN,
              "Subscription cancelled or connection closed during initialization"
            )
          );
        }

        subRecord.currentSeq = engineResult.currentSeq;

        const ackFrame: ServerSubscribedFrame = {
          type: "subscribed",
          projectId,
          currentSeq: engineResult.currentSeq,
        };

        // Step 1: Enqueue subscribed acknowledgement FIRST (while subRecord.state is still INITIALIZING)
        await this.writer.enqueue(ackFrame);

        // Step 2: Flush buffered initialization events SECOND in FIFO order
        // Loop continuously until buffer is completely drained to prevent stranding newly arrived events
        while (subRecord.initializationBuffer.length > 0) {
          if (
            inFlightRecord.isCancelled ||
            this._isStopped ||
            !this.lifecycle.isOpen ||
            (subRecord.state as SubscriptionState) === "CLOSED"
          ) {
            throw (
              inFlightRecord.cancellationError ??
              new RealtimeProtocolError(
                RealtimeErrorCode.FORBIDDEN,
                "Subscription cancelled or connection closed during buffer flush"
              )
            );
          }
          const wireEvent = subRecord.initializationBuffer.shift()!;
          await this.writer.enqueue({
            type: "event",
            event: wireEvent,
          });
        }

        // Step 3: Transition to ACTIVE synchronously now that ACK and buffer are completely flushed
        subRecord.state = "ACTIVE";

        resolvePromise(ackFrame);
      } catch (err) {
        // Rollback: unregister from DeliveryEngine if registered
        if (engineRegistered) {
          try {
            this.deliveryEngine.unsubscribeProject(projectId, subId);
          } catch (cleanupErr) {
            this.safeRecordDiagnostic(
              "DeliveryEngineCleanupAfterFailure",
              cleanupErr
            );
          }
        }
        if (subRecord) {
          subRecord.state = "CLOSED";
          subRecord.initializationBuffer.length = 0;
        }
        this._subscriptions.delete(projectId);
        rejectPromise(err);
      } finally {
        this._inFlightSubscriptions.delete(projectId);
      }
    })();

    return promise;
  }

  // --------------------------------------------------------------------------
  // Unsubscribe
  // --------------------------------------------------------------------------

  /**
   * Unsubscribes from a project event stream.
   * Cancels in-flight subscriptions, unregisters from DeliveryEngine,
   * enqueues ServerUnsubscribedFrame, and removes local state.
   * Completely idempotent: if not subscribed, returns an unsubscribed confirmation without error.
   */
  public async unsubscribe(
    request: ClientUnsubscribeFrame | unknown
  ): Promise<ServerUnsubscribedFrame> {
    const frame =
      typeof request === "object" && request !== null && !("action" in request)
        ? { action: "unsubscribe", ...request }
        : request;

    const parseResult = ClientUnsubscribeSchema.safeParse(frame);
    if (!parseResult.success) {
      throw new RealtimeProtocolError(
        RealtimeErrorCode.INVALID_FRAME,
        parseResult.error.issues[0]?.message ?? "Invalid unsubscribe frame",
        parseResult.error.format()
      );
    }

    const { projectId } = parseResult.data;

    // 1. Mark in-flight subscription cancelled if present
    const inFlight = this._inFlightSubscriptions.get(projectId);
    if (inFlight) {
      inFlight.isCancelled = true;
    }

    // 2. Remove active subscription if present
    const sub = this._subscriptions.get(projectId);
    if (sub) {
      this._subscriptions.delete(projectId);
      sub.state = "CLOSED";
      sub.initializationBuffer.length = 0;

      try {
        this.deliveryEngine.unsubscribeProject(projectId, sub.id);
      } catch (err) {
        this.safeRecordDiagnostic("DeliveryEngineUnsubscribe", err);
      }
    }

    const ack: ServerUnsubscribedFrame = {
      type: "unsubscribed",
      projectId,
    };

    if (this.lifecycle.isOpen && !this._isStopped) {
      try {
        await this.writer.enqueue(ack);
      } catch (err) {
        this.safeRecordDiagnostic("EnqueueUnsubscribedAck", err);
      }
    }

    return ack;
  }

  // --------------------------------------------------------------------------
  // Event Routing & Handlers
  // --------------------------------------------------------------------------

  /**
   * Routes a project event from DeliveryEngine through ConnectionWriter.
   * Handles initialization buffering, sequence monotonicity, canonical serialization,
   * and bounded writer admission failure.
   */
  private async routeEvent(
    projectId: string,
    subscriberId: string,
    event: ProjectEvent
  ): Promise<void> {
    if (this._isStopped || !this.lifecycle.isOpen) {
      return;
    }

    // Ensure event is not delivered to the wrong project
    if (event.projectId !== projectId) {
      return;
    }

    const sub = this._subscriptions.get(projectId);
    if (!sub || sub.id !== subscriberId || sub.state === "CLOSED") {
      return; // Already unsubscribed or mismatched subscriber instance
    }

    const wireEvent = serializeProjectEvent(event);

    // If still initializing, buffer up to maxInitializationBufferSize
    if (sub.state === "INITIALIZING") {
      if (
        sub.initializationBuffer.length >=
        this.limits.maxInitializationBufferSize
      ) {
        const overflowError = new RealtimeProtocolError(
          RealtimeErrorCode.SUBSCRIPTION_BUFFER_OVERFLOW,
          `Initialization buffer overflow for project ${projectId}`
        );
        this.safeRecordDiagnostic("InitializationBufferOverflow", overflowError);

        const inFlight = this._inFlightSubscriptions.get(projectId);
        if (inFlight) {
          inFlight.isCancelled = true;
          inFlight.cancellationError = overflowError;
        }

        sub.state = "CLOSED";
        sub.initializationBuffer.length = 0;
        this._subscriptions.delete(projectId);
        try {
          this.deliveryEngine.unsubscribeProject(projectId, sub.id);
        } catch (cleanupErr) {
          this.safeRecordDiagnostic("DeliveryEngineCleanupAfterOverflow", cleanupErr);
        }
        return;
      }
      sub.initializationBuffer.push(wireEvent);
      return;
    }

    // ACTIVE: forward directly to ConnectionWriter
    if (sub.state === "ACTIVE") {
      sub.currentSeq = Math.max(sub.currentSeq, event.seq);
      try {
        await this.writer.enqueue({
          type: "event",
          event: wireEvent,
        });
      } catch (err) {
        this.handleWriterAdmissionFailure(err, projectId, wireEvent);
      }
    }
  }

  /**
   * Handles DeliveryEngine eviction notice (e.g. member removed in DB during drain).
   */
  private handleEngineClose(projectId: string, subscriberId: string): void {
    const sub = this._subscriptions.get(projectId);
    if (sub && sub.id === subscriberId) {
      this._subscriptions.delete(projectId);
      sub.state = "CLOSED";
      sub.initializationBuffer.length = 0;

      if (this.lifecycle.isOpen && !this._isStopped) {
        this.writer
          .enqueue({
            type: "unsubscribed",
            projectId,
          })
          .catch((err) => {
            this.safeRecordDiagnostic("EnqueueEvictedUnsubscribed", err);
          });
      }
    }
  }

  /**
   * Bounded policy for writer admission failure (e.g. slow consumer exceeding queue/byte limits).
   */
  private handleWriterAdmissionFailure(
    err: unknown,
    projectId: string,
    _wireEvent: WireProjectEvent
  ): void {
    this.safeRecordDiagnostic("WriterAdmissionFailure", err);
    if (err instanceof BackpressureError) {
      // Slow consumer capacity exceeded: escalate to Stage 2 abrupt termination to prevent OOM
      this.lifecycle.terminateAbrupt(err);
    }
  }

  // --------------------------------------------------------------------------
  // Teardown
  // --------------------------------------------------------------------------

  /**
   * Idempotently tears down all subscription coordinator state.
   * Cancels in-flight requests, unsubscribes all active projects from DeliveryEngine,
   * clears buffers and maps, and detaches lifecycle listeners.
   */
  public teardown(_reason = "Connection lifecycle teardown"): void {
    if (this._isStopped) return;
    this._isStopped = true;

    // 1. Cancel in-flight subscriptions
    for (const inFlight of this._inFlightSubscriptions.values()) {
      inFlight.isCancelled = true;
    }
    this._inFlightSubscriptions.clear();

    // 2. Unsubscribe all active subscriptions from DeliveryEngine
    const activeSubs = Array.from(this._subscriptions.values());
    this._subscriptions.clear();

    for (const sub of activeSubs) {
      sub.state = "CLOSED";
      sub.initializationBuffer.length = 0;
      try {
        this.deliveryEngine.unsubscribeProject(sub.projectId, sub.id);
      } catch (err) {
        this.safeRecordDiagnostic("DeliveryEngineUnsubscribeTeardown", err);
      }
    }

    // 3. Detach lifecycle observer
    this.detachLifecycleObserver();
  }

  // --------------------------------------------------------------------------
  // Helper: Workspace ID Resolution
  // --------------------------------------------------------------------------

  private async getWorkspaceId(projectId: string): Promise<string> {
    if (this.workspaceId) {
      return this.workspaceId;
    }
    if (this.resolveWorkspaceId) {
      const wsId = await this.resolveWorkspaceId(projectId);
      if (!wsId) {
        throw new RealtimeProtocolError(
          RealtimeErrorCode.FORBIDDEN,
          `Cannot resolve workspace for project ${projectId}`
        );
      }
      return wsId;
    }
    return "default-workspace";
  }

  // --------------------------------------------------------------------------
  // Diagnostic Isolation
  // --------------------------------------------------------------------------

  private safeRecordDiagnostic(context: string, error: unknown): void {
    if (this._onDiagnostic) {
      try {
        this._onDiagnostic(context, error);
      } catch {
        // Observer exceptions are safely absorbed
      }
    }
  }
}
