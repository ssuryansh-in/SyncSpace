import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createApp } from "../../src/app.js";
import { createAuth } from "../../src/auth/index.js";
import { createEmailService, clearSentEmailsForTest } from "../../src/services/email.js";
import { loadEnv } from "../../src/config/env.js";
import { AppError } from "../../src/errors/index.js";
import { TaskService } from "../../src/services/task.js";
import { tasks, users } from "../../src/db/schema/index.js";
import { cleanTables, testDb, testSqlClient } from "./setup.js";

describe("Task Due-Date Filtering & Calendar Validation (Integration - M10 Stage 5)", () => {
  const testEnv = loadEnv({
    NODE_ENV: "test",
    PORT: "4000",
    DATABASE_URL:
      process.env["TEST_DATABASE_URL"] ||
      "postgres://syncspace:syncspace_dev_password@127.0.0.1:5432/syncspace_test",
    BETTER_AUTH_SECRET: "integration_test_secret_32_characters_minimum!",
    BETTER_AUTH_URL: "http://127.0.0.1:4000",
    ALLOWED_ORIGINS: "http://localhost:3000,http://127.0.0.1:4000",
  });

  const testEmailService = createEmailService(testEnv);
  let testAuth: ReturnType<typeof createAuth>;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    await cleanTables(testSqlClient);
    clearSentEmailsForTest();

    testAuth = createAuth({
      db: testDb,
      env: testEnv,
      emailService: testEmailService,
      rateLimit: { enabled: false },
    });

    app = createApp({
      config: testEnv,
      auth: testAuth,
      db: testDb,
      csrf: { enabled: false },
      rateLimit: { enabled: false },
    });
  });

  async function createAndLoginUser(
    name: string,
    email: string,
    password = "Password123!"
  ) {
    await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:4000",
      },
      body: JSON.stringify({ name, email, password }),
    });

    const [dbUser] = await testDb
      .select()
      .from(users)
      .where(eq(users.email, email));

    await testDb
      .update(users)
      .set({ emailVerified: true })
      .where(eq(users.id, dbUser.id));

    const loginRes = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:4000",
      },
      body: JSON.stringify({ email, password }),
    });

    return {
      user: dbUser,
      cookie: loginRes.headers.get("set-cookie")!,
    };
  }

  async function setupProjectWithSeedTasks() {
    const owner = await createAndLoginUser("Owner User", "due-owner@example.com");
    const member = await createAndLoginUser("Member User", "due-member@example.com");

    const wsRes = await app.request("/api/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: owner.cookie },
      body: JSON.stringify({ name: "Due Date Workspace" }),
    });
    const { workspace } = await wsRes.json();

    const addRes = await app.request(`/api/workspaces/${workspace.id}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: owner.cookie },
      body: JSON.stringify({ email: member.user.email, role: "member" }),
    });
    expect(addRes.status).toBe(200);

    const projRes = await app.request(`/api/workspaces/${workspace.id}/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: owner.cookie },
      body: JSON.stringify({ name: "Due Date Project" }),
    });
    const { project, columns } = await projRes.json();

    const createSeedTask = async (payload: {
      title: string;
      columnId: string;
      assigneeId?: string | null;
      dueDate?: string | null;
      archive?: boolean;
    }) => {
      const res = await app.request(`/api/projects/${project.id}/tasks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: owner.cookie,
          "Idempotency-Key": `due-seed-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          title: payload.title,
          columnId: payload.columnId,
          assigneeId: payload.assigneeId ?? null,
          dueDate: payload.dueDate ?? null,
        }),
      });
      expect(res.status).toBe(201);
      const { task } = await res.json();

      if (payload.archive) {
        const archRes = await app.request(`/api/tasks/${task.id}/archive`, {
          method: "POST",
          headers: { Cookie: owner.cookie },
        });
        expect(archRes.status).toBe(200);
      }

      return task as { id: string; title: string; dueDate: string | null };
    };

    const col0 = columns[0].id as string;
    const col1 = columns[1].id as string;

    const taskMay10 = await createSeedTask({
      title: "Due May 10",
      columnId: col0,
      assigneeId: owner.user.id,
      dueDate: "2026-05-10",
    });
    const taskJune01 = await createSeedTask({
      title: "Due June 01",
      columnId: col0,
      assigneeId: member.user.id,
      dueDate: "2026-06-01",
    });
    const taskJune15 = await createSeedTask({
      title: "Due June 15",
      columnId: col1,
      assigneeId: owner.user.id,
      dueDate: "2026-06-15",
    });
    const taskJuly01 = await createSeedTask({
      title: "Due July 01",
      columnId: col1,
      assigneeId: member.user.id,
      dueDate: "2026-07-01",
    });
    const taskUndated = await createSeedTask({
      title: "Undated Task",
      columnId: col0,
      assigneeId: owner.user.id,
      dueDate: null,
    });
    const taskArchivedJune01 = await createSeedTask({
      title: "Archived Due June 01",
      columnId: col0,
      assigneeId: owner.user.id,
      dueDate: "2026-06-01",
      archive: true,
    });

    return {
      owner,
      member,
      workspace,
      project,
      columns,
      seeded: {
        taskMay10,
        taskJune01,
        taskJune15,
        taskJuly01,
        taskUndated,
        taskArchivedJune01,
      },
    };
  }

  const sortedIds = (items: Array<{ id: string }>) =>
    items.map((item) => item.id).sort();

  it("filters inclusively by dueBefore and excludes later and undated tasks", async () => {
    const { owner, project, seeded } = await setupProjectWithSeedTasks();

    const res = await app.request(
      `/api/projects/${project.id}/tasks?dueBefore=2026-06-01`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(sortedIds(body.tasks)).toEqual(
      [seeded.taskMay10.id, seeded.taskJune01.id].sort()
    );
  });

  it("filters inclusively by dueAfter and excludes earlier and undated tasks", async () => {
    const { owner, project, seeded } = await setupProjectWithSeedTasks();

    const res = await app.request(
      `/api/projects/${project.id}/tasks?dueAfter=2026-06-01`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(sortedIds(body.tasks)).toEqual(
      [seeded.taskJune01.id, seeded.taskJune15.id, seeded.taskJuly01.id].sort()
    );
  });

  it("filters combined dueAfter + dueBefore range and supports exact single-day match", async () => {
    const { owner, project, seeded } = await setupProjectWithSeedTasks();

    const rangeRes = await app.request(
      `/api/projects/${project.id}/tasks?dueAfter=2026-06-01&dueBefore=2026-06-15`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(rangeRes.status).toBe(200);
    const rangeBody = await rangeRes.json();
    expect(sortedIds(rangeBody.tasks)).toEqual(
      [seeded.taskJune01.id, seeded.taskJune15.id].sort()
    );

    const exactDayRes = await app.request(
      `/api/projects/${project.id}/tasks?dueAfter=2026-06-01&dueBefore=2026-06-01`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(exactDayRes.status).toBe(200);
    const exactDayBody = await exactDayRes.json();
    expect(exactDayBody.tasks.map((t: any) => t.id)).toEqual([
      seeded.taskJune01.id,
    ]);
  });

  it("filters by hasDueDate=true and hasDueDate=false while excluding archived tasks", async () => {
    const { owner, project, seeded } = await setupProjectWithSeedTasks();

    const datedRes = await app.request(
      `/api/projects/${project.id}/tasks?hasDueDate=true`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(datedRes.status).toBe(200);
    const datedBody = await datedRes.json();
    expect(sortedIds(datedBody.tasks)).toEqual(
      [
        seeded.taskMay10.id,
        seeded.taskJune01.id,
        seeded.taskJune15.id,
        seeded.taskJuly01.id,
      ].sort()
    );

    const undatedRes = await app.request(
      `/api/projects/${project.id}/tasks?hasDueDate=false`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(undatedRes.status).toBe(200);
    const undatedBody = await undatedRes.json();
    expect(undatedBody.tasks.map((t: any) => t.id)).toEqual([
      seeded.taskUndated.id,
    ]);
  });

  it("combines due-date filters with columnId and assigneeId cleanly", async () => {
    const { owner, member, project, columns, seeded } =
      await setupProjectWithSeedTasks();

    const col0OwnerDated = await app.request(
      `/api/projects/${project.id}/tasks?columnId=${columns[0].id}&assigneeId=${owner.user.id}&hasDueDate=true`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(col0OwnerDated.status).toBe(200);
    expect((await col0OwnerDated.json()).tasks.map((t: any) => t.id)).toEqual([
      seeded.taskMay10.id,
    ]);

    const memberRange = await app.request(
      `/api/projects/${project.id}/tasks?assigneeId=${member.user.id}&dueAfter=2026-06-01&dueBefore=2026-07-01`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(memberRange.status).toBe(200);
    expect(sortedIds((await memberRange.json()).tasks)).toEqual(
      [seeded.taskJune01.id, seeded.taskJuly01.id].sort()
    );
  });

  it("preserves deterministic rankKey ASC, id ASC ordering when filtering", async () => {
    const { owner, project, columns, seeded } = await setupProjectWithSeedTasks();

    // Force identical rankKey across two matching June tasks to test secondary id ASC tie-break
    await testDb
      .update(tasks)
      .set({ rankKey: "0|zshared:" })
      .where(eq(tasks.id, seeded.taskJune01.id));
    await testDb
      .update(tasks)
      .set({ rankKey: "0|zshared:" })
      .where(eq(tasks.id, seeded.taskJune15.id));

    // Also insert a third active task with an earlier rankKey and matching June dueDate
    const earlierId = "00000000-0000-4000-8000-000000000001";
    await testDb.insert(tasks).values({
      id: earlierId,
      projectId: project.id,
      columnId: columns[0].id,
      title: "Earlier Rank June",
      createdBy: owner.user.id,
      rankKey: "0|aaaaaa:",
      version: 1,
      dueDate: "2026-06-10",
    });

    const res = await app.request(
      `/api/projects/${project.id}/tasks?dueAfter=2026-06-01&dueBefore=2026-06-20`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    const expectedTieOrder = [seeded.taskJune01.id, seeded.taskJune15.id].sort();
    expect(body.tasks.map((t: any) => t.id)).toEqual([
      earlierId,
      ...expectedTieOrder,
    ]);
  });

  it("rejects invalid filter parameters and impossible calendar dates with 400 VALIDATION_ERROR and requestId", async () => {
    const { owner, project } = await setupProjectWithSeedTasks();

    const invalidQueries = [
      "dueBefore=2026-2-5",
      "dueAfter=2026-02-29",
      "dueBefore=2026-04-31",
      "dueAfter=2026-07-10&dueBefore=2026-06-01",
      "hasDueDate=yes",
      "hasDueDate=false&dueBefore=2026-06-01",
      "hasDueDate=false&dueAfter=2026-06-01",
    ];

    for (const query of invalidQueries) {
      const res = await app.request(`/api/projects/${project.id}/tasks?${query}`, {
        headers: {
          Cookie: owner.cookie,
          "X-Request-Id": "due-filter-invalid-check",
        },
      });
      expect(res.status, `Query '${query}' should fail validation`).toBe(400);
      expect(res.headers.get("X-Request-Id")).toBe("due-filter-invalid-check");

      const body = await res.json();
      expect(body).toEqual({
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid query parameter",
          details: expect.any(Object),
          requestId: "due-filter-invalid-check",
        },
      });
    }

    // Service-level defensive guards reject invalid arguments even when called directly
    await expect(
      TaskService.listTasks(testDb, {
        projectId: project.id,
        callerId: owner.user.id,
        dueBefore: "2026-02-29",
      })
    ).rejects.toThrow(AppError);

    await expect(
      TaskService.listTasks(testDb, {
        projectId: project.id,
        callerId: owner.user.id,
        dueAfter: "2026-07-10",
        dueBefore: "2026-06-01",
      })
    ).rejects.toThrow(AppError);

    await expect(
      TaskService.listTasks(testDb, {
        projectId: project.id,
        callerId: owner.user.id,
        hasDueDate: false,
        dueBefore: "2026-06-01",
      })
    ).rejects.toThrow(AppError);
  });

  it("rejects impossible calendar dates with 400 VALIDATION_ERROR on task create and update instead of 500, while accepting leap days", async () => {
    const { owner, project, columns, seeded } = await setupProjectWithSeedTasks();

    const createBadRes = await app.request(`/api/projects/${project.id}/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: owner.cookie,
        "Idempotency-Key": "due-create-impossible",
        "X-Request-Id": "create-bad-date",
      },
      body: JSON.stringify({
        title: "Impossible Due Date Task",
        columnId: columns[0].id,
        dueDate: "2026-02-31",
      }),
    });
    expect(createBadRes.status).toBe(400);
    const createBadBody = await createBadRes.json();
    expect(createBadBody).toEqual({
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid task payload",
        details: expect.any(Object),
        requestId: "create-bad-date",
      },
    });

    const patchBadRes = await app.request(`/api/tasks/${seeded.taskMay10.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: owner.cookie,
        "X-Request-Id": "patch-bad-date",
      },
      body: JSON.stringify({
        dueDate: "2026-02-31",
        expectedVersion: 1,
      }),
    });
    expect(patchBadRes.status).toBe(400);
    const patchBadBody = await patchBadRes.json();
    expect(patchBadBody).toEqual({
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid update payload",
        details: expect.any(Object),
        requestId: "patch-bad-date",
      },
    });

    // Valid leap day is accepted
    const leapRes = await app.request(`/api/projects/${project.id}/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: owner.cookie,
        "Idempotency-Key": "due-create-leap-ok",
      },
      body: JSON.stringify({
        title: "Leap Day Task",
        columnId: columns[0].id,
        dueDate: "2024-02-29",
      }),
    });
    expect(leapRes.status).toBe(201);
    expect((await leapRes.json()).task.dueDate).toBe("2024-02-29");
  });

  it("keeps GET /api/projects/:projectId/board unfiltered even when due-date query params are passed", async () => {
    const { owner, project, seeded } = await setupProjectWithSeedTasks();

    const boardRes = await app.request(
      `/api/projects/${project.id}/board?dueBefore=2026-05-01&hasDueDate=true`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(boardRes.status).toBe(200);
    const boardBody = await boardRes.json();

    expect(sortedIds(boardBody.tasks)).toEqual(
      [
        seeded.taskMay10.id,
        seeded.taskJune01.id,
        seeded.taskJune15.id,
        seeded.taskJuly01.id,
        seeded.taskUndated.id,
      ].sort()
    );
  });

  it("returns identical 404 NOT_FOUND concealment for non-members even when due-date filters are supplied", async () => {
    const { project } = await setupProjectWithSeedTasks();
    const outsider = await createAndLoginUser("Outsider", "due-outsider@example.com");

    const crossRes = await app.request(
      `/api/projects/${project.id}/tasks?dueBefore=2026-06-01&hasDueDate=true`,
      { headers: { Cookie: outsider.cookie } }
    );
    expect(crossRes.status).toBe(404);
    const crossBody = await crossRes.json();
    expect(crossBody).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Project not found",
        requestId: expect.any(String),
      },
    });
    expect(crossRes.headers.get("X-Request-Id")).toBe(crossBody.error.requestId);

    const missingRes = await app.request(
      "/api/projects/99999999-9999-4999-8999-999999999999/tasks?dueBefore=2026-06-01&hasDueDate=true",
      { headers: { Cookie: outsider.cookie } }
    );
    expect(missingRes.status).toBe(404);
    const missingBody = await missingRes.json();
    expect(missingRes.headers.get("X-Request-Id")).toBe(
      missingBody.error.requestId
    );
    expect({
      ...crossBody,
      error: { ...crossBody.error, requestId: "normalized" },
    }).toEqual({
      ...missingBody,
      error: { ...missingBody.error, requestId: "normalized" },
    });
  });
});
