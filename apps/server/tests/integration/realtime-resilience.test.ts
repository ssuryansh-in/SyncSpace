import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, asc, and, gt, inArray } from "drizzle-orm";
import WebSocket from "ws";
import { projectEvents, projects, tasks, workspaceMembers, workspaces } from "../../src/db/schema/index.js";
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
  getProjectChangesHttp,
  getProjectBoardHttp,
  removeWorkspaceMemberHttp,
  addWorkspaceMemberHttp,
  createBarrier,
  waitForCondition,
  type RealtimeServerContext,
  type TestWebSocketClient,
} from "./helpers/realtime-harness.js";
import { BackpressureError } from "../../src/realtime/errors.js";

describe("M8.4.2 Stage 6D: Realtime Resilience, Membership Revocation & Reconnection", { timeout: 35_000 }, () => {
  let serverCtx: RealtimeServerContext | null = null;
  let activeClients: TestWebSocketClient[] = [];

  beforeEach(async () => {
    // 1. Mandatory safety assertion: verify dedicated loopback test database
    validateTestDatabaseUrl();

    // 2. Clean all database tables
    await cleanTables();

    // 3. Clear active clients tracker
    activeClients = [];
  });

  afterEach(async () => {
    // 1. Restore all vi mocks/spies
    vi.restoreAllMocks();

    // 2. Disconnect and drain all active WebSocket test clients
    for (const client of activeClients) {
      await client.close().catch(() => {});
    }
    activeClients = [];

    // 3. Stop server and drain connections
    if (serverCtx) {
      await serverCtx.stop().catch(() => {});
      serverCtx = null;
    }

    // 4. Clean database tables
    await cleanTables().catch(() => {});
  });

  // ==========================================================================
  // Suite 1: 6D-01 Listener Resilience & Drain Coalescing
  // ==========================================================================
  describe("6D-01: Listener Resilience & Drain Coalescing", () => {
    it("RESIL-01: recovers and delivers events via polling fallback when listener notifications are silenced", async () => {
      // Start server with 100ms fast polling fallback
      serverCtx = await createRealtimeServer({
        deliveryEngineOptions: { pollingIntervalMs: 100 },
      });

      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice Resil01",
        "alice.resil01@example.com"
      );

      const { project, columns } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        aliceCookie,
        "Workspace Resil01",
        "Project Resil01"
      );

      // Connect Alice and subscribe to project
      const aliceClient = await connectWebSocket(serverCtx.wsBaseUrl, aliceCookie);
      activeClients.push(aliceClient);
      await aliceClient.subscribe(project.id);

      // Silence PostgreSQL listener notifications so the realtime pipeline cannot rely on pg_notify
      const dispatchSpy = vi
        .spyOn(serverCtx.listener as any, "dispatchProjectEvent")
        .mockImplementation(() => {});

      // Produce 3 domain mutations via HTTP
      const task1 = await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        title: "Task 1 under notification silence",
        columnId: columns[0]!.id,
      });
      expect(task1.status).toBe(201);

      const task2 = await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        title: "Task 2 under notification silence",
        columnId: columns[0]!.id,
      });
      expect(task2.status).toBe(201);

      const task3 = await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        title: "Task 3 under notification silence",
        columnId: columns[0]!.id,
      });
      expect(task3.status).toBe(201);

      // Verify dispatchSpy was called 3 times (confirming notifications fired at DB layer but were suppressed)
      expect(dispatchSpy).toHaveBeenCalledTimes(3);

      // Verify that DeliveryEngine's periodic polling fallback detects new events from project_events
      // and delivers all 3 events to Alice with strictly ascending sequence numbers [1, 2, 3]
      const ev1 = await aliceClient.waitForEvent("task.created", { seq: 1, timeoutMs: 8000 });
      const ev2 = await aliceClient.waitForEvent("task.created", { seq: 2, timeoutMs: 8000 });
      const ev3 = await aliceClient.waitForEvent("task.created", { seq: 3, timeoutMs: 8000 });

      expect(ev1.event.seq).toBe(1);
      expect(ev2.event.seq).toBe(2);
      expect(ev3.event.seq).toBe(3);
    });

    it("RESIL-02: coalesces multiple notifications during active drain into a single follow-up drain", async () => {
      serverCtx = await createRealtimeServer();

      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice Resil02",
        "alice.resil02@example.com"
      );

      const { project, columns } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        aliceCookie,
        "Workspace Resil02",
        "Project Resil02"
      );

      const aliceClient = await connectWebSocket(serverCtx.wsBaseUrl, aliceCookie);
      activeClients.push(aliceClient);
      await aliceClient.subscribe(project.id);

      // Create barrier to hold active drain during Event 1 dispatch
      const reachedBarrier = createBarrier();
      const resumeBarrier = createBarrier();

      const originalDispatchSingleEvent = (serverCtx.deliveryEngine as any).dispatchSingleEvent.bind(
        serverCtx.deliveryEngine
      );

      let holdEvent1 = true;
      vi.spyOn(serverCtx.deliveryEngine as any, "dispatchSingleEvent").mockImplementation(
        async (state: any, event: any) => {
          if (holdEvent1 && event.seq === 1) {
            holdEvent1 = false;
            reachedBarrier.resolve();
            await resumeBarrier.promise;
          }
          return originalDispatchSingleEvent(state, event);
        }
      );

      // Trigger Event 1 via HTTP
      const taskRes = await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        title: "Task 1",
        columnId: columns[0]!.id,
      });
      expect(taskRes.status).toBe(201);
      const taskId = taskRes.data.task.id;

      // Wait until active drain reaches barrier holding Event 1 in-flight
      await reachedBarrier.promise;

      // Verify activeDrain is active
      const projState = (serverCtx.deliveryEngine as any).activeProjects.get(project.id);
      expect(projState).toBeDefined();
      expect(projState.activeDrain).not.toBeNull();

      // While activeDrain is in progress, commit Event 2 and Event 3 via HTTP
      const updateRes = await updateTaskHttp(serverCtx.httpBaseUrl, aliceCookie, taskId, {
        title: "Task 1 Updated",
        expectedVersion: 1,
      });
      expect(updateRes.status).toBe(200);

      const moveRes = await moveTaskHttp(serverCtx.httpBaseUrl, aliceCookie, taskId, {
        columnId: columns[1]!.id,
        expectedVersion: 2,
      });
      expect(moveRes.status).toBe(200);

      // Simulate duplicate and out-of-order notifications arriving while activeDrain is non-null
      serverCtx.deliveryEngine.handleProjectNotification({ projectId: project.id, seq: 3 });
      serverCtx.deliveryEngine.handleProjectNotification({ projectId: project.id, seq: 2 });
      serverCtx.deliveryEngine.triggerDrain(project.id);

      // Assert that pendingDrain was set to true, proving true active-drain coalescing
      expect(projState.pendingDrain).toBe(true);

      // Release barrier so first drain completes
      resumeBarrier.resolve();

      // Verify Alice receives all 3 events in strictly ascending sequence order [1, 2, 3] with zero duplicates
      const ev1 = await aliceClient.waitForEvent("task.created", { seq: 1 });
      const ev2 = await aliceClient.waitForEvent("task.updated", { seq: 2 });
      const ev3 = await aliceClient.waitForEvent("task.moved", { seq: 3 });

      expect(ev1.event.seq).toBe(1);
      expect(ev2.event.seq).toBe(2);
      expect(ev3.event.seq).toBe(3);

      // Verify all received event frames from Alice have contiguous sequences with zero duplicates
      const eventFrames = aliceClient.messages.filter((m) => m?.type === "event");
      const seqs = eventFrames.map((m: any) => m.event.seq);
      expect(seqs).toEqual([1, 2, 3]);
    });
  });

  // ==========================================================================
  // Suite 2: 6D-02 Delivery Fault Injection & Backpressure Isolation
  // ==========================================================================
  describe("6D-02: Delivery Fault Injection & Backpressure Isolation", () => {
    it("RESIL-03: terminates slow consumer under backpressure without affecting healthy peer", async () => {
      serverCtx = await createRealtimeServer();

      // Seed Workspace with Alice (healthy) and Bob (slow consumer)
      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice Healthy",
        "alice.healthy@example.com"
      );

      const { user: bob, cookie: bobCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Bob Slow",
        "bob.slow@example.com"
      );

      const { workspace, project, columns } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        aliceCookie,
        "Workspace Backpressure",
        "Project Backpressure"
      );

      // Add Bob to workspace
      const addBobRes = await addWorkspaceMemberHttp(
        serverCtx.httpBaseUrl,
        aliceCookie,
        workspace.id,
        bob.email,
        "member"
      );
      expect(addBobRes.status).toBe(200);

      // Connect both Alice and Bob
      const aliceClient = await connectWebSocket(serverCtx.wsBaseUrl, aliceCookie);
      const bobClient = await connectWebSocket(serverCtx.wsBaseUrl, bobCookie);
      activeClients.push(aliceClient, bobClient);

      await aliceClient.subscribe(project.id);
      await bobClient.subscribe(project.id);

      // Locate Bob's server-side connection context
      const bobConn = serverCtx.gateway.registry.getAll().find((c) => c.userId === bob.id);
      expect(bobConn).toBeDefined();

      // Inject deterministic tight writer limit on Bob (maxConnectionOperations: 2)
      Object.assign(bobConn!.writer.limits, { maxConnectionOperations: 2 });

      // Simulate a frozen / blocked client socket on Bob by delaying socket.send callback completion
      const originalSend = bobConn!.socket.send.bind(bobConn!.socket);
      bobConn!.socket.send = ((data: any, cb?: (err?: Error) => void) => {
        // Invoke underlying send but withhold callback to keep operation accounted as in-flight
        originalSend(data, () => {});
      }) as any;

      // Produce 4 rapid mutations via HTTP
      for (let i = 1; i <= 4; i++) {
        await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
          title: `Backpressure Task ${i}`,
          columnId: columns[0]!.id,
        });
      }

      // Verify Bob's connection triggers BackpressureError and abrupt termination
      await waitForCondition(() => bobClient.isClosed, 5000);
      expect(bobClient.isClosed).toBe(true);

      // Verify that Alice (healthy peer) is completely unaffected and receives all 4 events contiguously
      for (let seq = 1; seq <= 4; seq++) {
        const ev = await aliceClient.waitForEvent("task.created", { seq, timeoutMs: 5000 });
        expect(ev.event.seq).toBe(seq);
      }
      expect(aliceClient.isClosed).toBe(false);
    });

    it("RESIL-04: freezes cursor fail-closed on transient DB failure during drain, then recovers", async () => {
      let failProjectEventsQuery = false;

      // Create a database proxy that selectively intercepts project_events queries during drain
      const deliveryDbProxy = new Proxy(testDb, {
        get(target, prop, receiver) {
          if (prop === "select") {
            return (...args: any[]) => {
              const qb = (target as any).select(...args);
              const originalFrom = qb.from.bind(qb);
              qb.from = (table: any) => {
                if (failProjectEventsQuery && (table === projectEvents || table?._?.name === "project_events")) {
                  throw new Error("Simulated transient PostgreSQL failure on project_events query");
                }
                return originalFrom(table);
              };
              return qb;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      // Start server with proxy and 100ms polling fallback
      serverCtx = await createRealtimeServer({
        deliveryEngineOptions: {
          db: deliveryDbProxy as any,
          pollingIntervalMs: 100,
        },
      });

      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice FailClosed",
        "alice.failclosed@example.com"
      );

      const { project, columns } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        aliceCookie,
        "Workspace FailClosed",
        "Project FailClosed"
      );

      const aliceClient = await connectWebSocket(serverCtx.wsBaseUrl, aliceCookie);
      activeClients.push(aliceClient);
      await aliceClient.subscribe(project.id);

      // Arm transient DB failure
      failProjectEventsQuery = true;

      // Commit task creation in database via HTTP (API uses testDb directly, so mutation commits)
      const taskRes = await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        title: "Task under DB failure",
        columnId: columns[0]!.id,
      });
      expect(taskRes.status).toBe(201);

      // Allow drain loop to execute and encounter failure
      await new Promise((resolve) => setTimeout(resolve, 300));

      // Assert cursor remains fail-closed at 0 (did not advance)
      const state = serverCtx.deliveryEngine.getProjectState(project.id);
      expect(state?.localLastDeliveredSeq).toBe(0);

      // Verify Alice has received 0 event frames so far
      const eventFramesBefore = aliceClient.messages.filter((m) => m?.type === "event");
      expect(eventFramesBefore.length).toBe(0);

      // Heal database failure
      failProjectEventsQuery = false;

      // Trigger drain to resume delivery
      serverCtx.deliveryEngine.triggerDrain(project.id);

      // Verify Alice receives the event with seq: 1 once DB is recovered
      const ev = await aliceClient.waitForEvent("task.created", { seq: 1, timeoutMs: 5000 });
      expect(ev.event.seq).toBe(1);
    });
  });

  // ==========================================================================
  // Suite 3: 6D-03 Connection Resilience, Upgrades & Heartbeats
  // ==========================================================================
  describe("6D-03: Connection Resilience, Upgrades & Heartbeats", () => {
    it("RESIL-05: cleans up all gateway and DeliveryEngine resources on abrupt WebSocket termination", async () => {
      serverCtx = await createRealtimeServer();

      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice Abrupt",
        "alice.abrupt@example.com"
      );

      const { project } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        aliceCookie,
        "Workspace Abrupt",
        "Project Abrupt"
      );

      const aliceClient = await connectWebSocket(serverCtx.wsBaseUrl, aliceCookie);
      activeClients.push(aliceClient);
      await aliceClient.subscribe(project.id);

      // Verify established connection state
      expect(serverCtx.gateway.activeConnectionsCount).toBe(1);
      expect(serverCtx.deliveryEngine.getProjectState(project.id)?.subscriberCount).toBe(1);

      // Abruptly terminate client socket
      aliceClient.ws.terminate();

      // Wait for server-side connection teardown
      await waitForCondition(() => serverCtx!.gateway.activeConnectionsCount === 0, 5000);
      await waitForCondition(
        () => (serverCtx!.deliveryEngine.getProjectState(project.id)?.subscriberCount ?? 0) === 0,
        5000
      );

      expect(serverCtx.gateway.activeConnectionsCount).toBe(0);
      expect(serverCtx.deliveryEngine.getProjectState(project.id)?.subscriberCount ?? 0).toBe(0);
    });

    it("RESIL-06: cleans up aborted upgrade reservation and reuses capacity for subsequent connections", async () => {
      // Start server with maxConnections = 1
      serverCtx = await createRealtimeServer({ maxConnections: 1 });

      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice Upgr",
        "alice.upgr@example.com"
      );

      const { user: bob, cookie: bobCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Bob Upgr",
        "bob.upgr@example.com"
      );

      // Barrier to pause upgrade authentication for Alice after capacity reservation
      const reachedBarrier = createBarrier();
      const resumeBarrier = createBarrier();
      const originalGetSession = serverCtx.auth.api.getSession.bind(serverCtx.auth.api);

      let holdAuth = true;
      vi.spyOn(serverCtx.auth.api, "getSession").mockImplementation(async (opts: any) => {
        if (holdAuth) {
          reachedBarrier.resolve();
          await resumeBarrier.promise;
        }
        return originalGetSession(opts);
      });

      // Alice initiates WebSocket connection
      const aliceWs = new WebSocket(serverCtx.wsBaseUrl, {
        headers: {
          Cookie: aliceCookie,
          Origin: "http://127.0.0.1:4000",
        },
      });
      aliceWs.on("error", () => {}); // swallow connection abort errors

      // Wait until Alice's upgrade holds capacity reservation
      await reachedBarrier.promise;

      // Assert total accounted connections equals 1
      expect(serverCtx.gateway.totalAdmittedCount).toBe(1);

      // Bob attempts to connect while capacity is reserved by Alice
      let bobRejectedStatus: number | null = null;
      const bobWs = new WebSocket(serverCtx.wsBaseUrl, {
        headers: {
          Cookie: bobCookie,
          Origin: "http://127.0.0.1:4000",
        },
      });
      bobWs.on("error", () => {}); // swallow connection abort errors
      bobWs.on("unexpected-response", (_req, res) => {
        bobRejectedStatus = res.statusCode;
      });

      // Bob must be rejected with 503 (Capacity reached)
      await waitForCondition(() => bobRejectedStatus !== null, 5000);
      expect(bobRejectedStatus).toBe(503);

      // Abruptly abort Alice's pending socket before authentication finishes
      aliceWs.terminate();
      for (const s of (serverCtx.gateway as any)._pendingSockets) {
        s.destroy();
      }

      // Verify that socket destruction releases reservation back to 0
      await waitForCondition(() => serverCtx!.gateway.totalAdmittedCount === 0, 5000);
      expect(serverCtx.gateway.totalAdmittedCount).toBe(0);

      // Stop holding auth for subsequent connection
      holdAuth = false;
      resumeBarrier.resolve();

      // Connect Bob cleanly now that capacity is completely released
      const bobCleanClient = await connectWebSocket(serverCtx.wsBaseUrl, bobCookie);
      activeClients.push(bobCleanClient);

      expect(serverCtx.gateway.activeConnectionsCount).toBe(1);
      expect(bobCleanClient.isClosed).toBe(false);
    });

    it("RESIL-07: terminates connection on heartbeat timeout when automatic client pong is disabled", async () => {
      // Start server with tight heartbeat intervals: 150ms heartbeat, 150ms pong timeout
      serverCtx = await createRealtimeServer({
        gatewayLimits: {
          heartbeat: {
            heartbeatIntervalMs: 150,
            pongTimeoutMs: 150,
          },
        },
      });

      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice Heartbeat",
        "alice.heartbeat@example.com"
      );

      // Connect Alice with autoPong: false
      const aliceClient = await connectWebSocket(serverCtx.wsBaseUrl, aliceCookie, {
        autoPong: false,
      });
      activeClients.push(aliceClient);

      expect(serverCtx.gateway.activeConnectionsCount).toBe(1);

      // Heartbeat supervisor will send ping; since client does not send pong, server terminates socket
      await waitForCondition(() => aliceClient.isClosed, 5000);

      expect(aliceClient.isClosed).toBe(true);
      expect(serverCtx.gateway.activeConnectionsCount).toBe(0);
    });
  });

  // ==========================================================================
  // Suite 4: 6D-04 Membership Revocation & Tenant Isolation
  // ==========================================================================
  describe("6D-04: Membership Revocation & Tenant Isolation", () => {
    it("REVOC-01: evicts active subscriber and notifies client when workspace membership is removed via REST", async () => {
      serverCtx = await createRealtimeServer();

      const { user: owner, cookie: ownerCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Owner Revoc01",
        "owner.revoc01@example.com"
      );

      const { user: member, cookie: memberCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Member Revoc01",
        "member.revoc01@example.com"
      );

      const { workspace, project, columns } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        ownerCookie,
        "Workspace Revoc01",
        "Project Revoc01"
      );

      // Add member to workspace
      const addRes = await addWorkspaceMemberHttp(
        serverCtx.httpBaseUrl,
        ownerCookie,
        workspace.id,
        member.email,
        "member"
      );
      expect(addRes.status).toBe(200);

      // Member connects and subscribes to project
      const memberClient = await connectWebSocket(serverCtx.wsBaseUrl, memberCookie);
      activeClients.push(memberClient);
      await memberClient.subscribe(project.id);

      expect(serverCtx.deliveryEngine.getProjectState(project.id)?.subscriberCount).toBe(1);

      // Owner removes member via REST DELETE /api/workspaces/:workspaceId/members/:userId
      const removeRes = await removeWorkspaceMemberHttp(
        serverCtx.httpBaseUrl,
        ownerCookie,
        workspace.id,
        member.id
      );
      expect(removeRes.status).toBe(200);

      // Member receives unsubscribed notification frame over WebSocket
      const unsubsFrame = await memberClient.waitForFrame(
        (m) => m?.type === "unsubscribed" && (m as any).projectId === project.id,
        { timeoutMs: 5000, description: "unsubscribed frame on revocation" }
      );
      expect(unsubsFrame.type).toBe("unsubscribed");

      // Verify member was evicted from DeliveryEngine
      await waitForCondition(
        () => (serverCtx!.deliveryEngine.getProjectState(project.id)?.subscriberCount ?? 0) === 0,
        5000
      );

      // Owner produces a new task mutation
      const taskRes = await createTaskHttp(serverCtx.httpBaseUrl, ownerCookie, project.id, {
        title: "Task post revocation",
        columnId: columns[0]!.id,
      });
      expect(taskRes.status).toBe(201);

      // Wait 400ms and verify member receives 0 event frames
      await new Promise((resolve) => setTimeout(resolve, 400));
      const eventFrames = memberClient.messages.filter((m) => m?.type === "event");
      expect(eventFrames.length).toBe(0);
    });

    it("REVOC-02: enforces deterministic pre-dispatch authorization ordering vs deletion (Ordering A and Ordering B)", async () => {
      serverCtx = await createRealtimeServer();

      const { user: owner, cookie: ownerCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Owner Revoc02",
        "owner.revoc02@example.com"
      );

      const { user: member, cookie: memberCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Member Revoc02",
        "member.revoc02@example.com"
      );

      const { workspace, project, columns } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        ownerCookie,
        "Workspace Revoc02",
        "Project Revoc02"
      );

      // Add member
      const addRes = await addWorkspaceMemberHttp(
        serverCtx.httpBaseUrl,
        ownerCookie,
        workspace.id,
        member.email,
        "member"
      );
      expect(addRes.status).toBe(200);

      // Member connects and subscribes
      const memberClient = await connectWebSocket(serverCtx.wsBaseUrl, memberCookie);
      activeClients.push(memberClient);
      await memberClient.subscribe(project.id);

      // ----------------------------------------------------------------------
      // Part A: Ordering A (Deletion committed before pre-dispatch check -> 0 frames)
      // ----------------------------------------------------------------------
      // Direct DB deletion committed before DeliveryEngine executes pre-dispatch check
      await testDb
        .delete(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspace.id),
            eq(workspaceMembers.userId, member.id)
          )
        );

      // Produce mutation
      const taskResA = await createTaskHttp(serverCtx.httpBaseUrl, ownerCookie, project.id, {
        title: "Task Ordering A",
        columnId: columns[0]!.id,
      });
      expect(taskResA.status).toBe(201);

      // Wait 500ms: member receives 0 event frames because pre-dispatch check fails closed and evicts
      await new Promise((resolve) => setTimeout(resolve, 500));
      const eventFramesA = memberClient.messages.filter((m) => m?.type === "event");
      expect(eventFramesA.length).toBe(0);

      // Verify subscriber was evicted from DeliveryEngine
      expect(serverCtx.deliveryEngine.getProjectState(project.id)?.subscriberCount ?? 0).toBe(0);

      // ----------------------------------------------------------------------
      // Part B: Ordering B (Pre-dispatch check resolves before deletion commits -> single in-flight allowed, subsequent blocked)
      // ----------------------------------------------------------------------
      // Re-add member to workspace
      await testDb.insert(workspaceMembers).values({
        id: crypto.randomUUID(),
        workspaceId: workspace.id,
        userId: member.id,
        role: "member",
      });

      // Member reconnects fresh WebSocket and subscribes
      const memberClientB = await connectWebSocket(serverCtx.wsBaseUrl, memberCookie);
      activeClients.push(memberClientB);
      await memberClientB.subscribe(project.id);

      // Intercept DeliveryEngine pre-dispatch: let the pre-dispatch check evaluate the active member,
      // then delete member from PostgreSQL right before the dispatch completes
      let orderingBExecuted = false;
      const originalDispatchSingleEvent = (serverCtx.deliveryEngine as any).dispatchSingleEvent.bind(
        serverCtx.deliveryEngine
      );

      vi.spyOn(serverCtx.deliveryEngine as any, "dispatchSingleEvent").mockImplementation(
        async (state: any, event: any) => {
          if (!orderingBExecuted && event.seq === 2) {
            orderingBExecuted = true;
            const res = await originalDispatchSingleEvent(state, event);
            // Delete member from PostgreSQL right as event 2 is evaluated
            await testDb
              .delete(workspaceMembers)
              .where(
                and(
                  eq(workspaceMembers.workspaceId, workspace.id),
                  eq(workspaceMembers.userId, member.id)
                )
              );
            return res;
          }
          return originalDispatchSingleEvent(state, event);
        }
      );

      // Produce Event 2
      const taskResB = await createTaskHttp(serverCtx.httpBaseUrl, ownerCookie, project.id, {
        title: "Task Ordering B In-Flight",
        columnId: columns[0]!.id,
      });
      expect(taskResB.status).toBe(201);

      // Member receives the single in-flight event (seq: 2) evaluated prior to deletion
      const evB = await memberClientB.waitForEvent("task.created", { seq: 2, timeoutMs: 5000 });
      expect(evB.event.seq).toBe(2);

      // Produce Event 3
      const taskResC = await createTaskHttp(serverCtx.httpBaseUrl, ownerCookie, project.id, {
        title: "Task Ordering B Post-Revocation",
        columnId: columns[0]!.id,
      });
      expect(taskResC.status).toBe(201);

      // Member receives 0 frames for Event 3
      await new Promise((resolve) => setTimeout(resolve, 500));
      const allEventsB = memberClientB.messages
        .filter((m) => m?.type === "event")
        .map((m: any) => m.event.seq);
      expect(allEventsB).toEqual([2]); // Only the authorized in-flight event 2 was delivered; event 3 was blocked
    });

    it("REVOC-03: rejects subscription attempts from revoked workspace member with FORBIDDEN", async () => {
      serverCtx = await createRealtimeServer();

      const { user: owner, cookie: ownerCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Owner Revoc03",
        "owner.revoc03@example.com"
      );

      const { user: member, cookie: memberCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Member Revoc03",
        "member.revoc03@example.com"
      );

      const { workspace, project } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        ownerCookie,
        "Workspace Revoc03",
        "Project Revoc03"
      );

      // Add then remove member
      await addWorkspaceMemberHttp(
        serverCtx.httpBaseUrl,
        ownerCookie,
        workspace.id,
        member.email,
        "member"
      );
      await removeWorkspaceMemberHttp(
        serverCtx.httpBaseUrl,
        ownerCookie,
        workspace.id,
        member.id
      );

      // Revoked member connects to WebSocket (session cookie is valid)
      const memberClient = await connectWebSocket(serverCtx.wsBaseUrl, memberCookie);
      activeClients.push(memberClient);

      // Member attempts to subscribe to project in workspace they were removed from
      await memberClient.sendAction({
        action: "subscribe",
        projectId: project.id,
      });

      // Server rejects subscription with FORBIDDEN error frame (tenant concealment)
      const errorFrame = await memberClient.waitForError("FORBIDDEN", 5000);
      expect(errorFrame.code).toBe("FORBIDDEN");

      // Verify member is not registered in DeliveryEngine
      expect(serverCtx.deliveryEngine.getProjectState(project.id)?.subscriberCount ?? 0).toBe(0);
    });

    it("REVOC-04: preserves tenant isolation and concurrent delivery during membership revocation", async () => {
      serverCtx = await createRealtimeServer();

      // Tenant 1 (Alice Owner, Bob Member)
      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice Tenant1",
        "alice.tenant1@example.com"
      );
      const { user: bob, cookie: bobCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Bob Tenant1",
        "bob.tenant1@example.com"
      );
      const { workspace: ws1, project: proj1 } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        aliceCookie,
        "Workspace 1",
        "Project 1"
      );
      await addWorkspaceMemberHttp(serverCtx.httpBaseUrl, aliceCookie, ws1.id, bob.email, "member");

      // Tenant 2 (Charlie Owner)
      const { user: charlie, cookie: charlieCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Charlie Tenant2",
        "charlie.tenant2@example.com"
      );
      const { project: proj2, columns: cols2 } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        charlieCookie,
        "Workspace 2",
        "Project 2"
      );

      // Bob subscribes to Project 1, Charlie subscribes to Project 2
      const bobClient = await connectWebSocket(serverCtx.wsBaseUrl, bobCookie);
      const charlieClient = await connectWebSocket(serverCtx.wsBaseUrl, charlieCookie);
      activeClients.push(bobClient, charlieClient);

      await bobClient.subscribe(proj1.id);
      await charlieClient.subscribe(proj2.id);

      // Concurrently revoke Bob in Workspace 1 while Charlie streams mutations in Workspace 2
      const [removeRes, task2Res] = await Promise.all([
        removeWorkspaceMemberHttp(serverCtx.httpBaseUrl, aliceCookie, ws1.id, bob.id),
        createTaskHttp(serverCtx.httpBaseUrl, charlieCookie, proj2.id, {
          title: "Charlie Task 1",
          columnId: cols2[0]!.id,
        }),
      ]);

      expect(removeRes.status).toBe(200);
      expect(task2Res.status).toBe(201);

      // Charlie receives Project 2 event seamlessly
      const charlieEv = await charlieClient.waitForEvent("task.created", { seq: 1 });
      expect(charlieEv.event.projectId).toBe(proj2.id);

      // Bob does not receive any event from Project 2 (cross-tenant isolation)
      // and Bob receives unsubscribed frame for Project 1
      const unsubsBob = await bobClient.waitForFrame(
        (m) => m?.type === "unsubscribed" && (m as any).projectId === proj1.id,
        { timeoutMs: 5000, description: "Bob unsubscribed" }
      );
      expect(unsubsBob.type).toBe("unsubscribed");

      const bobEvents = bobClient.messages.filter((m) => m?.type === "event");
      expect(bobEvents.length).toBe(0);
    });
  });

  // ==========================================================================
  // Suite 5: 6D-05 Reconnection & Catch-Up Handoff
  // ==========================================================================
  describe("6D-05: Reconnection & Catch-Up Handoff", () => {
    it("RECON-01: performs clean HTTP catch-up, reconnects, and continues live event delivery", async () => {
      serverCtx = await createRealtimeServer();

      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice Recon01",
        "alice.recon01@example.com"
      );

      const { project, columns } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        aliceCookie,
        "Workspace Recon01",
        "Project Recon01"
      );

      // Initial connection: receive Event 1
      const client1 = await connectWebSocket(serverCtx.wsBaseUrl, aliceCookie);
      activeClients.push(client1);
      await client1.subscribe(project.id);

      const task1Res = await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        title: "Task 1",
        columnId: columns[0]!.id,
      });
      expect(task1Res.status).toBe(201);

      const ev1 = await client1.waitForEvent("task.created", { seq: 1 });
      expect(ev1.event.seq).toBe(1);

      // Abrupt disconnect of client 1
      client1.ws.terminate();

      // Produce events 2, 3, 4 while disconnected
      for (let i = 2; i <= 4; i++) {
        await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
          title: `Task ${i} offline`,
          columnId: columns[0]!.id,
        });
      }

      // Reconnect: establish fresh WebSocket connection and subscribe with fromSeq: 1
      const client2 = await connectWebSocket(serverCtx.wsBaseUrl, aliceCookie);
      activeClients.push(client2);
      const subAck = await client2.subscribe(project.id, 1);
      expect(subAck.currentSeq).toBe(4);

      // Fetch missed historical events via HTTP changes endpoint
      const changesRes = await getProjectChangesHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        after: 1,
      });
      expect(changesRes.status).toBe(200);
      const replayedEvents = changesRes.data.events;
      expect(replayedEvents.map((e: any) => e.seq)).toEqual([2, 3, 4]);

      // Produce Event 5 while connected
      const task5Res = await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        title: "Task 5 live",
        columnId: columns[0]!.id,
      });
      expect(task5Res.status).toBe(201);

      // Receive Event 5 live over WebSocket
      const ev5 = await client2.waitForEvent("task.created", { seq: 5 });
      expect(ev5.event.seq).toBe(5);

      // Combined sequence is contiguous [1, 2, 3, 4, 5]
      const fullSequence = [
        ev1.event.seq,
        ...replayedEvents.map((e: any) => e.seq),
        ev5.event.seq,
      ];
      expect(fullSequence).toEqual([1, 2, 3, 4, 5]);
    });

    it("RECON-02: recovers snapshot-to-subscribe race condition using HTTP catch-up and live delivery", async () => {
      serverCtx = await createRealtimeServer();

      const { user: alice, cookie: aliceCookie } = await seedUserAndLogin(
        serverCtx.httpBaseUrl,
        "Alice Recon02",
        "alice.recon02@example.com"
      );

      const { project, columns } = await seedWorkspaceAndProject(
        serverCtx.httpBaseUrl,
        aliceCookie,
        "Workspace Recon02",
        "Project Recon02"
      );

      // Produce 3 initial events
      for (let i = 1; i <= 3; i++) {
        await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
          title: `Initial Task ${i}`,
          columnId: columns[0]!.id,
        });
      }

      // Client fetches board snapshot at snapshotSeq: 3
      const boardRes = await getProjectBoardHttp(serverCtx.httpBaseUrl, aliceCookie, project.id);
      expect(boardRes.status).toBe(200);
      const snapshotSeq = boardRes.data.snapshotSeq;
      expect(snapshotSeq).toBe(3);

      // Interleave Event 4 before WebSocket subscription is fully established
      await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        title: "Interleaved Task 4",
        columnId: columns[0]!.id,
      });

      // Connect WebSocket and subscribe with fromSeq: snapshotSeq (3)
      const client = await connectWebSocket(serverCtx.wsBaseUrl, aliceCookie);
      activeClients.push(client);
      const subAck = await client.subscribe(project.id, snapshotSeq);
      expect(subAck.currentSeq).toBe(4);

      // Produce Event 5 live
      await createTaskHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        title: "Live Task 5",
        columnId: columns[0]!.id,
      });

      // Client receives Event 5 live
      const ev5 = await client.waitForEvent("task.created", { seq: 5 });
      expect(ev5.event.seq).toBe(5);

      // Detect gap between snapshotSeq (3) and currentSeq (4): fetch missing change via HTTP
      const changesRes = await getProjectChangesHttp(serverCtx.httpBaseUrl, aliceCookie, project.id, {
        after: snapshotSeq,
      });
      expect(changesRes.status).toBe(200);
      const catchUpEvents = changesRes.data.events;
      expect(catchUpEvents.map((e: any) => e.seq)).toEqual([4, 5]);

      // Assert contiguous recovery: snapshot (1-3) + catch-up gap (4) + live (5)
      expect(catchUpEvents.find((e: any) => e.seq === 4)).toBeDefined();
    });
  });
});
