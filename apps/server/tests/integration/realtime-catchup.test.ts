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
  getProjectChangesHttp,
  getProjectBoardHttp,
  type RealtimeServerContext,
  type TestWebSocketClient,
} from "./helpers/realtime-harness.js";

describe("M8.4.2 Stage 6C: Protocol C Catch-Up and Live Handoff Integration", { timeout: 30_000 }, () => {
  let serverCtx: RealtimeServerContext | null = null;
  let activeClients: TestWebSocketClient[] = [];

  beforeEach(async () => {
    // 1. Mandatory safety assertion: verify dedicated loopback test database
    validateTestDatabaseUrl();

    // 2. Clean all database tables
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

    // 3. Clean database tables
    await cleanTables().catch(() => {});
  });

  // ==========================================================================
  // CATCHUP-01: Historical Replay
  // ==========================================================================
  it("CATCHUP-01: replays all missing durable events in strictly ascending sequence order upon catch-up subscription", async () => {
    const { user, cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Alice Catchup",
      "alice.catchup1@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Workspace C01",
      "Project C01"
    );

    // 1. Produce 3 durable events while client is disconnected/unsubscribed
    const task1Res = await createTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      {
        title: "Historical Task 1",
        columnId: columns[0]!.id,
      }
    );
    expect(task1Res.status).toBe(201);

    const task2Res = await createTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      {
        title: "Historical Task 2",
        columnId: columns[0]!.id,
      }
    );
    expect(task2Res.status).toBe(201);

    const update1Res = await updateTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      task1Res.data.task.id,
      {
        title: "Historical Task 1 Updated",
        expectedVersion: 1,
      }
    );
    expect(update1Res.status).toBe(200);

    // 2. Verify authoritative durable state in PostgreSQL
    const [projectRow] = await testDb
      .select({ lastSeq: projects.lastSeq })
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(projectRow).toBeDefined();
    expect(projectRow!.lastSeq).toBe(3);

    const durableEvents = await testDb
      .select()
      .from(projectEvents)
      .where(eq(projectEvents.projectId, project.id))
      .orderBy(asc(projectEvents.seq));
    expect(durableEvents.length).toBe(3);
    expect(durableEvents.map((e) => e.seq)).toEqual([1, 2, 3]);

    // 3. Connect WebSocket client and subscribe with a stale cursor (fromSeq: 0)
    const client = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client);

    const subAck = await client.subscribe(project.id, 0);
    expect(subAck.type).toBe("subscribed");
    expect(subAck.projectId).toBe(project.id);
    expect(subAck.currentSeq).toBe(3);

    // 4. Client observes gap (currentSeq: 3 > fromSeq: 0) and queries catch-up feed
    const changesRes = await getProjectChangesHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      { after: 0, limit: 50 }
    );
    expect(changesRes.status).toBe(200);
    expect(changesRes.data.currentSeq).toBe(3);
    expect(changesRes.data.hasMore).toBe(false);

    const replayedEvents = changesRes.data.events as Array<{
      id: string;
      seq: number;
      eventType: string;
      entityId: string;
      actorId: string;
      payload: Record<string, unknown>;
    }>;

    // 5. Verify strictly ascending sequence ordering and no missing/duplicate events
    expect(replayedEvents.length).toBe(3);
    expect(replayedEvents.map((e) => e.seq)).toEqual([1, 2, 3]);

    // 6. Compare replayed events 1-to-1 against durable project_events rows
    for (let i = 0; i < durableEvents.length; i++) {
      const dbEv = durableEvents[i]!;
      const repEv = replayedEvents[i]!;
      expect(repEv.id).toBe(dbEv.id);
      expect(repEv.seq).toBe(dbEv.seq);
      expect(repEv.eventType).toBe(dbEv.eventType);
      expect(repEv.entityId).toBe(dbEv.entityId);
      expect(repEv.actorId).toBe(user.id);
    }
  });

  // ==========================================================================
  // CATCHUP-02: Cursor Already Current
  // ==========================================================================
  it("CATCHUP-02: skips historical replay when cursor matches current durable sequence and transitions cleanly to live delivery", async () => {
    const { cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Bob Current",
      "bob.current@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Workspace C02",
      "Project C02"
    );

    // 1. Produce 2 durable events
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 1",
      columnId: columns[0]!.id,
    });
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 2",
      columnId: columns[0]!.id,
    });

    // 2. Connect and subscribe with cursor equal to current sequence (fromSeq: 2)
    const client = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client);

    const subAck = await client.subscribe(project.id, 2);
    expect(subAck.type).toBe("subscribed");
    expect(subAck.projectId).toBe(project.id);
    expect(subAck.currentSeq).toBe(2);

    // 3. Verify no historical events are replayed
    const changesRes = await getProjectChangesHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      { after: 2 }
    );
    expect(changesRes.status).toBe(200);
    expect(changesRes.data.events).toEqual([]);
    expect(changesRes.data.currentSeq).toBe(2);
    expect(changesRes.data.hasMore).toBe(false);

    // 4. Produce subsequent live mutation
    const liveTaskRes = await createTaskHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      {
        title: "Live Task 3",
        columnId: columns[0]!.id,
      }
    );
    expect(liveTaskRes.status).toBe(201);

    // 5. Verify the new event is delivered live over WebSocket exactly once
    const eventFrame = await client.waitForEvent("task.created", { seq: 3 });
    expect(eventFrame.event.seq).toBe(3);
    expect(eventFrame.event.entityId).toBe(liveTaskRes.data.task.id);

    // Ensure no redundant duplicate frames were received
    const eventFramesForSeq3 = client.receivedMessages.filter(
      (m) => m.type === "event" && (m as any).event?.seq === 3
    );
    expect(eventFramesForSeq3.length).toBe(1);
  });

  // ==========================================================================
  // CATCHUP-03: Cursor Behind by One
  // ==========================================================================
  it("CATCHUP-03: replays strictly the single missing event when cursor is behind by one and continues with live sequence", async () => {
    const { cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Charlie BehindOne",
      "charlie.behind1@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Workspace C03",
      "Project C03"
    );

    // 1. Produce 3 durable events (seq 1, 2, 3)
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 1",
      columnId: columns[0]!.id,
    });
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 2",
      columnId: columns[0]!.id,
    });
    const task3Res = await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 3",
      columnId: columns[0]!.id,
    });

    // 2. Client subscribes from cursor immediately preceding the newest event (fromSeq: 2)
    const client = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client);

    const subAck = await client.subscribe(project.id, 2);
    expect(subAck.currentSeq).toBe(3);

    // 3. Catch-up query fetches only missing event(s)
    const changesRes = await getProjectChangesHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      { after: 2 }
    );
    expect(changesRes.status).toBe(200);
    expect(changesRes.data.events.length).toBe(1);
    expect(changesRes.data.events[0].seq).toBe(3);
    expect(changesRes.data.events[0].entityId).toBe(task3Res.data.task.id);

    // 4. Produce next mutation (seq 4) and verify live delivery continues cleanly
    const task4Res = await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Live Task 4",
      columnId: columns[0]!.id,
    });
    expect(task4Res.status).toBe(201);

    const liveFrame = await client.waitForEvent("task.created", { seq: 4 });
    expect(liveFrame.event.seq).toBe(4);
    expect(liveFrame.event.entityId).toBe(task4Res.data.task.id);
  });

  // ==========================================================================
  // CATCHUP-04: Replay-to-Live Handoff
  // ==========================================================================
  it("CATCHUP-04: guarantees gapless, duplicate-free sequence ordering across the replay-to-live handoff boundary under concurrent mutations", async () => {
    const { cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Diana Handoff",
      "diana.handoff@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Workspace C04",
      "Project C04"
    );

    // 1. Create durable historical events (seq 1, seq 2)
    const t1 = await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Historical 1",
      columnId: columns[0]!.id,
    });
    const t2 = await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Historical 2",
      columnId: columns[0]!.id,
    });
    expect(t1.status).toBe(201);
    expect(t2.status).toBe(201);

    // 2. Connect client and initiate subscription from stale cursor (fromSeq: 0)
    const client = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client);

    const subAck = await client.subscribe(project.id, 0);
    expect(subAck.currentSeq).toBe(2);

    // 3. Trigger concurrent mutations right at the handoff boundary
    // Client is registered for live delivery; mutations commit and fire NOTIFY
    const [m3, m4] = await Promise.all([
      createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
        title: "Concurrent Task 3",
        columnId: columns[0]!.id,
      }),
      createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
        title: "Concurrent Task 4",
        columnId: columns[0]!.id,
      }),
    ]);
    expect(m3.status).toBe(201);
    expect(m4.status).toBe(201);

    // 4. Perform catch-up fetch
    const changesRes = await getProjectChangesHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      { after: 0, limit: 50 }
    );
    expect(changesRes.status).toBe(200);

    // 5. Await live event delivery for the latest sequence (seq: 4) as observable synchronization barrier
    await client.waitForEvent("task.created", { seq: 4, timeoutMs: 10_000 });

    // 6. Execute Protocol C client reconciliation:
    // Gather all events from catch-up replay and live WebSocket delivery
    const replayedEvents = changesRes.data.events as Array<{ seq: number; id: string }>;
    const liveEventFrames = client.receivedMessages
      .filter((m) => m.type === "event")
      .map((m) => (m as any).event as { seq: number; id: string });

    // Combine with deduplication by event id / seq
    const combinedBySeq = new Map<number, { seq: number; id: string }>();
    for (const ev of replayedEvents) {
      combinedBySeq.set(ev.seq, ev);
    }
    for (const ev of liveEventFrames) {
      combinedBySeq.set(ev.seq, ev);
    }

    const mergedSequences = Array.from(combinedBySeq.keys()).sort((a, b) => a - b);

    // 7. Invariant Verification:
    // - Gapless: strictly contiguous sequences [1, 2, 3, 4]
    // - No event lost at the handoff boundary
    // - Applied sequence ends at latest durable sequence (4)
    expect(mergedSequences).toEqual([1, 2, 3, 4]);

    const [dbProject] = await testDb
      .select({ lastSeq: projects.lastSeq })
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(dbProject!.lastSeq).toBe(4);
  });

  // ==========================================================================
  // CATCHUP-05: ACK Progression & Protocol Frame Semantics
  // ==========================================================================
  it("CATCHUP-05: enforces authoritative sequence acknowledgement and strictly rejects invalid client actions without corrupting state", async () => {
    const { cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Edward Ack",
      "edward.ack@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Workspace C05",
      "Project C05"
    );

    // 1. Produce 3 durable events
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 1",
      columnId: columns[0]!.id,
    });
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 2",
      columnId: columns[0]!.id,
    });
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 3",
      columnId: columns[0]!.id,
    });

    // 2. Connect client and send subscribe frame with fromSeq: 1
    const client = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client);

    const subAck = await client.subscribe(project.id, 1);

    // 3. Verify server ACK accurately reflects current committed sequence
    // It must not lag behind or advance beyond events actually committed in PostgreSQL
    expect(subAck.type).toBe("subscribed");
    expect(subAck.projectId).toBe(project.id);
    expect(subAck.currentSeq).toBe(3);

    const [dbProject] = await testDb
      .select({ lastSeq: projects.lastSeq })
      .from(projects)
      .where(eq(projects.id, project.id));
    expect(subAck.currentSeq).toBe(dbProject!.lastSeq);

    // 4. Test Protocol Semantics: Client-to-server action frames are strictly
    // subscribe, unsubscribe, and ping. Sending an unhandled action (e.g. { action: "ack", seq: 3 })
    // must be strictly rejected with INVALID_FRAME without terminating the connection
    const errorWaiter = client.waitForError("INVALID_FRAME");
    await client.sendAction({ action: "ack", seq: 3 });
    const errFrame = await errorWaiter;
    expect(errFrame.type).toBe("error");
    expect(errFrame.code).toBe("INVALID_FRAME");

    // 5. Verify connection and subscription state remain healthy
    // Test ping-pong round-trip
    const pongWaiter = client.waitForFrame<{ type: "pong"; timestamp: number }>(
      (m) => m?.type === "pong"
    );
    await client.sendAction({ action: "ping", timestamp: 888_999 });
    const pong = await pongWaiter;
    expect(pong.timestamp).toBe(888_999);

    // 6. Verify subsequent live mutation continues to be delivered properly
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 4 Live",
      columnId: columns[0]!.id,
    });

    const liveFrame = await client.waitForEvent("task.created", { seq: 4 });
    expect(liveFrame.event.seq).toBe(4);
  });

  // ==========================================================================
  // CATCHUP-06: Duplicate Subscription & Reconnect Catch-Up
  // ==========================================================================
  it("CATCHUP-06: handles duplicate subscriptions and reconnect catch-up idempotently without duplicate event delivery", async () => {
    const { cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "Fiona Duplicate",
      "fiona.dup@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Workspace C06",
      "Project C06"
    );

    // 1. Produce 2 durable events
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 1",
      columnId: columns[0]!.id,
    });
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 2",
      columnId: columns[0]!.id,
    });

    // 2. Connect Client 1 and subscribe
    const client1 = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client1);

    const ack1 = await client1.subscribe(project.id, 0);
    expect(ack1.currentSeq).toBe(2);

    // 3. Issue a duplicate subscribe frame on the same active connection
    const ack1Dup = await client1.subscribe(project.id, 0);
    expect(ack1Dup.type).toBe("subscribed");
    expect(ack1Dup.projectId).toBe(project.id);
    expect(ack1Dup.currentSeq).toBe(2);

    // 4. Trigger mutation (seq 3) and assert Client 1 receives exactly 1 event frame
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 3",
      columnId: columns[0]!.id,
    });

    await client1.waitForEvent("task.created", { seq: 3 });
    const framesForSeq3 = client1.receivedMessages.filter(
      (m) => m.type === "event" && (m as any).event?.seq === 3
    );
    expect(framesForSeq3.length).toBe(1);

    // 5. Cleanly disconnect Client 1
    await client1.close();

    // 6. Reconnect Client 2 with last applied cursor (fromSeq: 3)
    const client2 = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client2);

    const ack2 = await client2.subscribe(project.id, 3);
    expect(ack2.currentSeq).toBe(3);

    // 7. Trigger mutation (seq 4) and verify Client 2 receives seq 4 smoothly
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 4 Post-Reconnect",
      columnId: columns[0]!.id,
    });

    const frame4 = await client2.waitForEvent("task.created", { seq: 4 });
    expect(frame4.event.seq).toBe(4);
  });

  // ==========================================================================
  // CATCHUP-07: Gap and Invalid Cursor Handling
  // ==========================================================================
  it("CATCHUP-07: validates cursor parameters, detects future gaps with 410 CURSOR_RESET, and enables snapshot recovery", async () => {
    const { cookie } = await seedUserAndLogin(
      serverCtx!.httpBaseUrl,
      "George Gap",
      "george.gap@example.com"
    );

    const { project, columns } = await seedWorkspaceAndProject(
      serverCtx!.httpBaseUrl,
      cookie,
      "Workspace C07",
      "Project C07"
    );

    // 1. Produce 2 durable events (seq 1, seq 2)
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 1",
      columnId: columns[0]!.id,
    });
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 2",
      columnId: columns[0]!.id,
    });

    const client = await connectWebSocket(serverCtx!.wsBaseUrl, cookie);
    activeClients.push(client);

    // 2. Test WebSocket Frame Validations:
    // 2a. Negative cursor rejected with INVALID_FRAME
    let errWaiter = client.waitForError("INVALID_FRAME");
    await client.sendAction({
      action: "subscribe",
      projectId: project.id,
      fromSeq: -1,
    });
    let err = await errWaiter;
    expect(err.code).toBe("INVALID_FRAME");

    // 2b. Non-integer cursor rejected with INVALID_FRAME
    errWaiter = client.waitForError("INVALID_FRAME");
    await client.sendAction({
      action: "subscribe",
      projectId: project.id,
      fromSeq: 12.34,
    });
    err = await errWaiter;
    expect(err.code).toBe("INVALID_FRAME");

    // 2c. Malformed JSON text rejected with MALFORMED_JSON
    errWaiter = client.waitForError("MALFORMED_JSON");
    await client.sendRaw("not a valid json {{{");
    err = await errWaiter;
    expect(err.code).toBe("MALFORMED_JSON");

    // 2d. Invalid non-UUID project ID rejected with INVALID_FRAME
    errWaiter = client.waitForError("INVALID_FRAME");
    await client.sendAction({
      action: "subscribe",
      projectId: "not-a-valid-uuid",
    });
    err = await errWaiter;
    expect(err.code).toBe("INVALID_FRAME");

    // 3. Test Catch-Up REST Endpoint Validations & Gap Detection:
    // 3a. Invalid non-integer / negative query parameter rejected with 400
    const invalidQueryRes = await getProjectChangesHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      { after: -5 }
    );
    expect(invalidQueryRes.status).toBe(400);

    // 3b. Future cursor gap detection:
    // Database is at seq: 2, but client requests after: 999
    const gapRes = await getProjectChangesHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id,
      { after: 999 }
    );
    expect(gapRes.status).toBe(410); // 410 Gone / CURSOR_RESET
    expect(gapRes.data.error.code).toBe("CURSOR_RESET");

    // 4. Snapshot Recovery Flow:
    // Client observes 410 CURSOR_RESET and recovers by fetching full board snapshot
    const boardRes = await getProjectBoardHttp(
      serverCtx!.httpBaseUrl,
      cookie,
      project.id
    );
    expect(boardRes.status).toBe(200);
    expect(boardRes.data.snapshotSeq).toBe(2);
    expect(boardRes.data.tasks.length).toBe(2);

    // Client resumes subscription with recovered snapshotSeq
    const subAck = await client.subscribe(project.id, boardRes.data.snapshotSeq);
    expect(subAck.currentSeq).toBe(2);

    // 5. Subsequent mutation continues cleanly
    await createTaskHttp(serverCtx!.httpBaseUrl, cookie, project.id, {
      title: "Task 3 Post-Recovery",
      columnId: columns[0]!.id,
    });

    const liveFrame = await client.waitForEvent("task.created", { seq: 3 });
    expect(liveFrame.event.seq).toBe(3);
  });
});
