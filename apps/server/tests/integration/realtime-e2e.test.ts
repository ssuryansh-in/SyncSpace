import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq, asc } from "drizzle-orm";
import { projectEvents, projects, tasks } from "../../src/db/schema/index.js";
import { cleanTables, testDb, validateTestDatabaseUrl } from "./setup.js";
import {
  createRealtimeServer,
  connectWebSocket,
  seedUserAndLogin,
  seedWorkspaceAndProject,
  createTaskHttp,
  updateTaskHttp,
  moveTaskHttp,
  archiveTaskHttp,
  createCommentHttp,
  type RealtimeServerContext,
  type TestWebSocketClient,
} from "./helpers/realtime-harness.js";

describe("M8.4.2 Stage 6B: Live Pipeline and Tenant Isolation (E2E)", () => {
  let serverCtx: RealtimeServerContext | null = null;
  let activeClients: TestWebSocketClient[] = [];

  beforeEach(async () => {
    // 1. Mandatory safety assertion
    validateTestDatabaseUrl();

    // 2. Clean database tables
    await cleanTables();

    // 3. Start dedicated loopback server with full real-time stack
    serverCtx = await createRealtimeServer();
    activeClients = [];
  });

  afterEach(async () => {
    // 1. Disconnect and drain all active WebSocket test clients
    for (const client of activeClients) {
      await client.close().catch(() => {});
    }
    activeClients = [];

    // 2. Stop server and drain connections
    if (serverCtx) {
      await serverCtx.stop().catch(() => {});
      serverCtx = null;
    }

    // 3. Clean tables
    await cleanTables().catch(() => {});
  });

  // ==========================================================================
  // E2E-01: Task Creation Live Delivery
  // ==========================================================================
  it("E2E-01: delivers task.created event with contiguous sequence matching database", async () => {
    const { user, cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Alice Test",
      "alice.e2e@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Alice Workspace",
      "Alice Project"
    );

    const client = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client);

    // Subscribe to project
    const subAck = await client.subscribe(project.id);
    expect(subAck.type).toBe("subscribed");
    expect(subAck.projectId).toBe(project.id);
    expect(subAck.currentSeq).toBe(0);

    // Issue HTTP mutation: Create Task
    const createRes = await createTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      {
        title: "E2E Live Task",
        columnId: columns[0]!.id,
        description: "Testing end-to-end task creation delivery",
      }
    );
    expect(createRes.status).toBe(201);
    const createdTask = createRes.data.task;
    expect(createdTask).toBeDefined();

    // Await WebSocket delivery
    const eventFrame = await client.waitForEvent("task.created");
    expect(eventFrame.type).toBe("event");
    expect(eventFrame.event.projectId).toBe(project.id);
    expect(eventFrame.event.eventType).toBe("task.created");
    expect(eventFrame.event.seq).toBe(1);
    expect(eventFrame.event.actorId).toBe(user.id);
    expect(eventFrame.event.entityType).toBe("task");
    expect(eventFrame.event.entityId).toBe(createdTask.id);

    const taskPayload = eventFrame.event.payload["task"] as Record<string, unknown>;
    expect(taskPayload).toBeDefined();
    expect(taskPayload["title"]).toBe("E2E Live Task");
    expect(taskPayload["id"]).toBe(createdTask.id);

    // Privacy invariant check: description is not leaked in changes
    const changesPayload = eventFrame.event.payload["changes"] as Record<string, unknown>;
    expect(changesPayload).toBeDefined();
    expect(changesPayload["description"]).toEqual({ changed: true });

    // Directly verify PostgreSQL project_events persistence
    const [dbEvent] = await testDb
      .select()
      .from(projectEvents)
      .where(eq(projectEvents.projectId, project.id));

    expect(dbEvent).toBeDefined();
    expect(dbEvent.seq).toBe(1);
    expect(dbEvent.eventType).toBe("task.created");
    expect(dbEvent.actorId).toBe(user.id);
    expect(dbEvent.entityId).toBe(createdTask.id);
  });

  // ==========================================================================
  // E2E-02: Sequential Mutations Live Pipeline
  // ==========================================================================
  it("E2E-02: streams sequential task mutations with strictly contiguous sequence numbers", async () => {
    const { user, cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Bob Test",
      "bob.e2e@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Bob Workspace",
      "Bob Project"
    );

    const colA = columns[0]!;
    const colB = columns[1] ?? columns[0]!;

    const client = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client);

    await client.subscribe(project.id);

    // 1. Task Creation (seq 1)
    const createRes = await createTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      {
        title: "Pipeline Task",
        columnId: colA.id,
      }
    );
    expect(createRes.status).toBe(201);
    const task = createRes.data.task;

    const ev1 = await client.waitForEvent("task.created", { seq: 1 });
    expect(ev1.event.seq).toBe(1);
    expect((ev1.event.payload["task"] as any).title).toBe("Pipeline Task");

    // 2. Task Update (seq 2)
    const updateRes = await updateTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      task.id,
      {
        title: "Pipeline Task Renamed",
        expectedVersion: task.version,
      }
    );
    expect(updateRes.status).toBe(200);
    const updatedTask = updateRes.data.task;

    const ev2 = await client.waitForEvent("task.updated", { seq: 2 });
    expect(ev2.event.seq).toBe(2);
    expect((ev2.event.payload["task"] as any).title).toBe("Pipeline Task Renamed");
    expect((ev2.event.payload["changes"] as any).title).toEqual({
      from: "Pipeline Task",
      to: "Pipeline Task Renamed",
    });

    // 3. Task Move (seq 3)
    const moveRes = await moveTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      task.id,
      {
        columnId: colB.id,
        expectedVersion: updatedTask.version,
      }
    );
    expect(moveRes.status).toBe(200);

    const ev3 = await client.waitForEvent("task.moved", { seq: 3 });
    expect(ev3.event.seq).toBe(3);
    expect((ev3.event.payload["task"] as any).columnId).toBe(colB.id);

    // 4. Comment Creation (seq 4)
    const commentRes = await createCommentHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      task.id,
      "First task comment"
    );
    expect(commentRes.status).toBe(201);

    const ev4 = await client.waitForEvent("comment.created", { seq: 4 });
    expect(ev4.event.seq).toBe(4);
    expect(ev4.event.entityId).toBe(commentRes.data.comment.id);
    // Privacy invariant check: comment body is NEVER leaked in event payload
    expect(ev4.event.payload["body"]).toBeUndefined();

    // 5. Task Archive (seq 5)
    const archiveRes = await archiveTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      task.id
    );
    expect(archiveRes.status).toBe(200);

    const ev5 = await client.waitForEvent("task.archived", { seq: 5 });
    expect(ev5.event.seq).toBe(5);
    expect((ev5.event.payload["task"] as any).archivedAt).not.toBeNull();

    // Verify all 5 events exist in PostgreSQL with strict contiguous sequence [1..5]
    const dbEvents = await testDb
      .select()
      .from(projectEvents)
      .where(eq(projectEvents.projectId, project.id))
      .orderBy(asc(projectEvents.seq));

    expect(dbEvents.length).toBe(5);
    expect(dbEvents.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(dbEvents.map((e) => e.eventType)).toEqual([
      "task.created",
      "task.updated",
      "task.moved",
      "comment.created",
      "task.archived",
    ]);
  });

  // ==========================================================================
  // E2E-03: Transaction Abort, Domain Invariance & Sequence Continuity
  // ==========================================================================
  /**
   * Note on verification scope:
   * In SyncSpace's transactional domain model, optimistic concurrency checks (expectedVersion)
   * occur within an open transaction under row locks before any database write mutations are executed.
   * Consequently, this test verifies that an aborted transaction rolls back cleanly without mutating
   * domain state, without inserting event rows, without advancing projects.last_seq, and without
   * emitting phantom WebSocket events, maintaining strictly contiguous sequence allocation for
   * subsequent valid mutations.
   *
   * This test does NOT verify rollback after partial database writes (e.g. failure occurring midway
   * through multi-table writes). Partial-write rollback and database constraint aborts are independently
   * verified by lower-level database lifecycle tests:
   * - `tests/integration/task-lifecycle-events.test.ts` (Scenario H: Rollback & Notification Atomicity)
   * - `tests/integration/project-lifecycle-events.test.ts` (Scenario H: Rollback & Notification Atomicity)
   */
  it("E2E-03: guarantees transaction abort, domain invariance, zero event emission, and sequence continuity on version conflict", async () => {
    const { user, cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Charlie Test",
      "charlie.e2e@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Charlie Workspace",
      "Charlie Project"
    );

    const client = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client);

    await client.subscribe(project.id);

    // 1. Initial valid mutation (seq 1)
    const initRes = await createTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      {
        title: "Initial Valid Task",
        columnId: columns[0]!.id,
      }
    );
    expect(initRes.status).toBe(201);
    const initialTask = initRes.data.task;

    await client.waitForEvent("task.created", { seq: 1 });

    // 2. Aborted mutation inside transaction: update with stale expectedVersion
    const conflictRes = await updateTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      initialTask.id,
      {
        title: "Conflicting Update",
        expectedVersion: 9999, // Stale version triggers 409 inside transaction
      }
    );
    expect(conflictRes.status).toBe(409);

    // 3. Finding 6B-03: Verify domain state invariance in PostgreSQL
    const [dbTaskAfterConflict] = await testDb
      .select()
      .from(tasks)
      .where(eq(tasks.id, initialTask.id));
    expect(dbTaskAfterConflict).toBeDefined();
    expect(dbTaskAfterConflict.version).toBe(initialTask.version);
    expect(dbTaskAfterConflict.title).toBe(initialTask.title);
    expect(dbTaskAfterConflict.columnId).toBe(initialTask.columnId);

    // 4. Verify event table invariance: no event beyond seq 1 exists
    const eventsAfterAbort = await testDb
      .select()
      .from(projectEvents)
      .where(eq(projectEvents.projectId, project.id));
    expect(eventsAfterAbort.length).toBe(1);

    // 5. Verify project sequence invariance: lastSeq was not incremented
    const [dbProjectAfterConflict] = await testDb
      .select()
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(dbProjectAfterConflict.lastSeq).toBe(1);

    // 6. Establish observation boundary: perform next valid mutation
    const validUpdateRes = await updateTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      initialTask.id,
      {
        title: "Valid Subsequent Update",
        expectedVersion: initialTask.version,
      }
    );
    expect(validUpdateRes.status).toBe(200);

    // The client must receive the valid update at seq 2 — strictly contiguous, no gap!
    const ev2 = await client.waitForEvent("task.updated", { seq: 2 });
    expect(ev2.event.seq).toBe(2);
    expect((ev2.event.payload["task"] as any).title).toBe("Valid Subsequent Update");

    // Verify client received exactly 2 events in total: seq 1 and seq 2
    const eventFrames = client.messages.filter((m) => m.type === "event");
    expect(eventFrames.length).toBe(2);
    expect(eventFrames.map((m: any) => m.event.seq)).toEqual([1, 2]);
  });

  // ==========================================================================
  // E2E-04: Multi-Tenant Workspace Isolation & Concealment
  // ==========================================================================
  it("E2E-04: enforces strict workspace isolation, cross-tenant concealment, and zero event leakage under concurrent mutations", async () => {
    // Tenant A setup
    const tenantA = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Tenant A Owner",
      "owner.a@example.com"
    );
    const wsA = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      tenantA.cookie,
      "Workspace A",
      "Project A"
    );

    // Tenant B setup
    const tenantB = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Tenant B Owner",
      "owner.b@example.com"
    );
    const wsB = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      tenantB.cookie,
      "Workspace B",
      "Project B"
    );

    // Client A connects and subscribes to Project A
    const clientA = await connectWebSocket(serverCtx!.wsBaseUrl, tenantA.cookie);
    activeClients.push(clientA);
    const ackA = await clientA.subscribe(wsA.project.id);
    expect(ackA.type).toBe("subscribed");

    // Client B connects and subscribes to Project B
    const clientB = await connectWebSocket(serverCtx!.wsBaseUrl, tenantB.cookie);
    activeClients.push(clientB);
    const ackB = await clientB.subscribe(wsB.project.id);
    expect(ackB.type).toBe("subscribed");

    // Cross-tenant subscription attempt: Client B attempts to subscribe to Project A
    await clientB.sendAction({
      action: "subscribe",
      projectId: wsA.project.id,
    });
    const forbiddenError = await clientB.waitForError("FORBIDDEN");
    expect(forbiddenError.type).toBe("error");
    expect(forbiddenError.code).toBe("FORBIDDEN");

    // Finding 6B-02: Perform genuine concurrent mutations in Project A and Project B
    const [taskARes, taskBRes] = await Promise.all([
      createTaskHttp(
        serverCtx!.httpBaseUrl,
        tenantA.cookie,
        wsA.project.id,
        {
          title: "Workspace A Task 1",
          columnId: wsA.columns[0]!.id,
        }
      ),
      createTaskHttp(
        serverCtx!.httpBaseUrl,
        tenantB.cookie,
        wsB.project.id,
        {
          title: "Workspace B Task 1",
          columnId: wsB.columns[0]!.id,
        }
      ),
    ]);
    expect(taskARes.status).toBe(201);
    expect(taskBRes.status).toBe(201);
    const taskA1 = taskARes.data.task;
    const taskB1 = taskBRes.data.task;

    // Client A receives Project A task.created event (seq: 1)
    const evA1 = await clientA.waitForEvent("task.created", { seq: 1 });
    expect(evA1.event.projectId).toBe(wsA.project.id);
    expect((evA1.event.payload["task"] as any).title).toBe("Workspace A Task 1");

    // Client B receives Project B task.created event (seq: 1)
    const evB1 = await clientB.waitForEvent("task.created", { seq: 1 });
    expect(evB1.event.projectId).toBe(wsB.project.id);
    expect((evB1.event.payload["task"] as any).title).toBe("Workspace B Task 1");

    // Finding 6B-01: Deterministic Causal Synchronization Barrier
    // Replace arbitrary setTimeout with causal subsequent mutations on both projects.
    // Because PostgreSQL LISTEN/NOTIFY, DeliveryEngine, and WebSocket queues operate in strict
    // causal FIFO order, receiving the seq: 2 barrier events guarantees that both event delivery
    // pipelines have completely drained up to and including the second mutation.
    const [barrierARes, barrierBRes] = await Promise.all([
      updateTaskHttp(serverCtx!.httpBaseUrl, tenantA.cookie, taskA1.id, {
        title: "Workspace A Task 1 Updated",
        expectedVersion: taskA1.version,
      }),
      updateTaskHttp(serverCtx!.httpBaseUrl, tenantB.cookie, taskB1.id, {
        title: "Workspace B Task 1 Updated",
        expectedVersion: taskB1.version,
      }),
    ]);
    expect(barrierARes.status).toBe(200);
    expect(barrierBRes.status).toBe(200);

    const barrierEvA = await clientA.waitForEvent("task.updated", { seq: 2 });
    expect(barrierEvA.event.projectId).toBe(wsA.project.id);

    const barrierEvB = await clientB.waitForEvent("task.updated", { seq: 2 });
    expect(barrierEvB.event.projectId).toBe(wsB.project.id);

    // Assert Client A has received strictly Project A events [seq 1, seq 2] and zero Project B events
    const clientAEvents = clientA.messages.filter((m) => m.type === "event");
    expect(clientAEvents.length).toBe(2);
    expect(clientAEvents.map((m: any) => m.event.seq)).toEqual([1, 2]);
    expect(clientAEvents.every((m: any) => m.event.projectId === wsA.project.id)).toBe(true);
    expect(clientAEvents.some((m: any) => m.event.projectId === wsB.project.id)).toBe(false);

    // Assert Client B has received strictly Project B events [seq 1, seq 2] and zero Project A events
    const clientBEvents = clientB.messages.filter((m) => m.type === "event");
    expect(clientBEvents.length).toBe(2);
    expect(clientBEvents.map((m: any) => m.event.seq)).toEqual([1, 2]);
    expect(clientBEvents.every((m: any) => m.event.projectId === wsB.project.id)).toBe(true);
    expect(clientBEvents.some((m: any) => m.event.projectId === wsA.project.id)).toBe(false);
  });
});
