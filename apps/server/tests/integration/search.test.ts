import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createApp } from "../../src/app.js";
import { createAuth } from "../../src/auth/index.js";
import { createEmailService, clearSentEmailsForTest } from "../../src/services/email.js";
import { loadEnv } from "../../src/config/env.js";
import {
  users,
  workspaces,
  projects,
  projectColumns,
  tasks,
} from "../../src/db/schema/index.js";
import { cleanTables, testDb, testSqlClient, validateTestDatabaseUrl } from "./setup.js";

describe("Project Full-Text Search API (Integration - M9)", () => {
  const testUrl = validateTestDatabaseUrl();
  const testEnv = loadEnv({
    NODE_ENV: "test",
    PORT: "4000",
    DATABASE_URL: testUrl,
    BETTER_AUTH_SECRET: "integration_test_secret_32_characters_minimum!",
    BETTER_AUTH_URL: "http://127.0.0.1:4000",
    ALLOWED_ORIGINS: "http://localhost:3000,http://127.0.0.1:4000",
  });

  const testEmailService = createEmailService(testEnv);
  let testAuth: ReturnType<typeof createAuth>;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    validateTestDatabaseUrl();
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
      .where(eq(users.id, dbUser!.id));

    const loginRes = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:4000",
      },
      body: JSON.stringify({ email, password }),
    });

    const cookie = loginRes.headers.get("set-cookie")!;
    return { user: dbUser!, cookie };
  }

  async function setupWorkspaceAndProject(
    ownerName = "Search Owner",
    ownerEmail = "search-owner@example.com",
    workspaceName = "Search Workspace",
    projectName = "Search Project"
  ) {
    const owner = await createAndLoginUser(ownerName, ownerEmail);

    const wsRes = await app.request("/api/workspaces", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: owner.cookie,
      },
      body: JSON.stringify({ name: workspaceName }),
    });
    const { workspace } = await wsRes.json();

    const projRes = await app.request(`/api/workspaces/${workspace.id}/projects`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: owner.cookie,
      },
      body: JSON.stringify({ name: projectName }),
    });
    const { project } = await projRes.json();

    const cols = await testDb
      .select()
      .from(projectColumns)
      .where(eq(projectColumns.projectId, project.id));

    return { owner, workspace, project, columns: cols };
  }

  async function createTask(
    cookie: string,
    projectId: string,
    columnId: string,
    title: string,
    description = ""
  ) {
    const res = await app.request(`/api/projects/${projectId}/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookie,
        "Idempotency-Key": `search-seed-${crypto.randomUUID()}`,
      },
      body: JSON.stringify({ title, columnId, description }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    return body.task;
  }

  it("1-3. matches terms in title, description, and combined title + description", async () => {
    const { owner, project, columns } = await setupWorkspaceAndProject();
    const colId = columns[0]!.id;

    const titleOnly = await createTask(
      owner.cookie,
      project.id,
      colId,
      "Implement authentication gateway",
      "Handles sessions"
    );
    const descOnly = await createTask(
      owner.cookie,
      project.id,
      colId,
      "Fix dashboard layout",
      "Resolve token refresh race condition"
    );
    const combined = await createTask(
      owner.cookie,
      project.id,
      colId,
      "Postgres backup scheduler",
      "Automated snapshot verification"
    );
    await createTask(
      owner.cookie,
      project.id,
      colId,
      "Unrelated UI styling",
      "Adjust button padding"
    );

    // 1. Title matching
    const res1 = await app.request(`/api/projects/${project.id}/search?q=authentication`, {
      headers: { Cookie: owner.cookie },
    });
    expect(res1.status).toBe(200);
    const data1 = await res1.json();
    expect(data1.total).toBe(1);
    expect(data1.tasks.map((t: any) => t.id)).toEqual([titleOnly.id]);

    // 2. Description matching
    const res2 = await app.request(`/api/projects/${project.id}/search?q=refresh`, {
      headers: { Cookie: owner.cookie },
    });
    expect(res2.status).toBe(200);
    const data2 = await res2.json();
    expect(data2.total).toBe(1);
    expect(data2.tasks.map((t: any) => t.id)).toEqual([descOnly.id]);

    // 3. Combined title and description matching
    const res3 = await app.request(
      `/api/projects/${project.id}/search?q=${encodeURIComponent("postgres snapshot")}`,
      {
        headers: { Cookie: owner.cookie },
      }
    );
    expect(res3.status).toBe(200);
    const data3 = await res3.json();
    expect(data3.total).toBe(1);
    expect(data3.tasks.map((t: any) => t.id)).toEqual([combined.id]);
  });

  it("4. supports English stemming across inflections", async () => {
    const { owner, project, columns } = await setupWorkspaceAndProject();
    const colId = columns[0]!.id;

    const task = await createTask(
      owner.cookie,
      project.id,
      colId,
      "Configuring database migrations",
      "Monitors running background workers"
    );

    const res = await app.request(`/api/projects/${project.id}/search?q=configure%20migrate`, {
      headers: { Cookie: owner.cookie },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.total).toBe(1);
    expect(data.tasks[0].id).toBe(task.id);
  });

  it("5. orders results deterministically by ts_rank DESC, updatedAt DESC, id ASC", async () => {
    const { owner, project, columns } = await setupWorkspaceAndProject();
    const colId = columns[0]!.id;

    // Lower rank: single mention
    const lowRank = await createTask(
      owner.cookie,
      project.id,
      colId,
      "Latency investigation",
      "Check API response times"
    );
    // Higher rank: repeated mentions of latency
    const highRank = await createTask(
      owner.cookie,
      project.id,
      colId,
      "Latency latency optimization",
      "Reduce latency spikes and latency tails"
    );

    const rankRes = await app.request(`/api/projects/${project.id}/search?q=latency`, {
      headers: { Cookie: owner.cookie },
    });
    expect(rankRes.status).toBe(200);
    const rankData = await rankRes.json();
    expect(rankData.tasks.map((t: any) => t.id)).toEqual([highRank.id, lowRank.id]);

    // Tie-breaking check with identical text and explicit updatedAt / id values
    const olderTime = new Date("2026-01-01T10:00:00.000Z");
    const newerTime = new Date("2026-01-02T10:00:00.000Z");

    const idA = "00000000-0000-4000-8000-000000000001";
    const idB = "00000000-0000-4000-8000-000000000002";
    const idNewer = "00000000-0000-4000-8000-000000000003";

    await testDb.insert(tasks).values([
      {
        id: idB,
        projectId: project.id,
        columnId: colId,
        title: "Tiebreaker keyword",
        description: "Identical text body",
        createdBy: owner.user.id,
        rankKey: "0|tieb00:",
        version: 1,
        createdAt: olderTime,
        updatedAt: olderTime,
      },
      {
        id: idA,
        projectId: project.id,
        columnId: colId,
        title: "Tiebreaker keyword",
        description: "Identical text body",
        createdBy: owner.user.id,
        rankKey: "0|tiea00:",
        version: 1,
        createdAt: olderTime,
        updatedAt: olderTime,
      },
      {
        id: idNewer,
        projectId: project.id,
        columnId: colId,
        title: "Tiebreaker keyword",
        description: "Identical text body",
        createdBy: owner.user.id,
        rankKey: "0|tien00:",
        version: 1,
        createdAt: olderTime,
        updatedAt: newerTime,
      },
    ]);

    const tieRes = await app.request(`/api/projects/${project.id}/search?q=tiebreaker`, {
      headers: { Cookie: owner.cookie },
    });
    expect(tieRes.status).toBe(200);
    const tieData = await tieRes.json();
    expect(tieData.tasks.map((t: any) => t.id)).toEqual([idNewer, idA, idB]);
  });

  it("6. excludes archived tasks from both results and total", async () => {
    const { owner, project, columns } = await setupWorkspaceAndProject();
    const colId = columns[0]!.id;

    const active = await createTask(
      owner.cookie,
      project.id,
      colId,
      "Security audit active",
      "Verify headers"
    );
    const toArchive = await createTask(
      owner.cookie,
      project.id,
      colId,
      "Security audit archived",
      "Verify old headers"
    );

    const archiveRes = await app.request(`/api/tasks/${toArchive.id}/archive`, {
      method: "POST",
      headers: { Cookie: owner.cookie },
    });
    expect(archiveRes.status).toBe(200);

    const res = await app.request(`/api/projects/${project.id}/search?q=security`, {
      headers: { Cookie: owner.cookie },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.total).toBe(1);
    expect(data.tasks.map((t: any) => t.id)).toEqual([active.id]);
  });

  it("7. enforces project isolation within the same workspace", async () => {
    const { owner, workspace, project: projectA, columns: colsA } = await setupWorkspaceAndProject();

    const projBRes = await app.request(`/api/workspaces/${workspace.id}/projects`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: owner.cookie,
      },
      body: JSON.stringify({ name: "Project B" }),
    });
    const { project: projectB } = await projBRes.json();
    const colsB = await testDb
      .select()
      .from(projectColumns)
      .where(eq(projectColumns.projectId, projectB.id));

    const taskA = await createTask(owner.cookie, projectA.id, colsA[0]!.id, "Deployment pipeline A");
    await createTask(owner.cookie, projectB.id, colsB[0]!.id, "Deployment pipeline B");

    const res = await app.request(`/api/projects/${projectA.id}/search?q=deployment`, {
      headers: { Cookie: owner.cookie },
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.total).toBe(1);
    expect(data.tasks.map((t: any) => t.id)).toEqual([taskA.id]);
  });

  it("8-9. enforces cross-workspace isolation (404 concealment) and unauthenticated rejection (401)", async () => {
    const { owner: ownerA, project: projectA, columns: colsA } = await setupWorkspaceAndProject(
      "Owner A",
      "ownera@example.com",
      "Workspace A",
      "Project A"
    );
    const outsider = await createAndLoginUser("Outsider B", "outsiderb@example.com");

    await createTask(ownerA.cookie, projectA.id, colsA[0]!.id, "Confidential roadmap");

    // 9. Unauthenticated access -> 401
    const unauthRes = await app.request(`/api/projects/${projectA.id}/search?q=confidential`);
    expect(unauthRes.status).toBe(401);
    const unauthBody = await unauthRes.json();
    expect(unauthBody.error.code).toBe("UNAUTHENTICATED");

    // 8a. Cross-workspace member access -> 404 concealment
    const crossRes = await app.request(`/api/projects/${projectA.id}/search?q=confidential`, {
      headers: { Cookie: outsider.cookie },
    });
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

    // 8b. Cross-workspace whitespace query also returns 404 (not 200 empty)
    const crossWhitespaceRes = await app.request(`/api/projects/${projectA.id}/search?q=%20%20%20`, {
      headers: { Cookie: outsider.cookie },
    });
    expect(crossWhitespaceRes.status).toBe(404);

    // 8c. Non-existent project UUID returns identical 404 body apart from requestId
    const missingProjRes = await app.request(
      `/api/projects/99999999-9999-4999-8999-999999999999/search?q=confidential`,
      { headers: { Cookie: ownerA.cookie } }
    );
    expect(missingProjRes.status).toBe(404);
    const missingBody = await missingProjRes.json();
    expect(missingProjRes.headers.get("X-Request-Id")).toBe(
      missingBody.error.requestId
    );
    expect({
      ...missingBody,
      error: { ...missingBody.error, requestId: "normalized" },
    }).toEqual({
      ...crossBody,
      error: { ...crossBody.error, requestId: "normalized" },
    });
  });

  it("10. paginates results and reports exact total even when offset exceeds result count", async () => {
    const { owner, project, columns } = await setupWorkspaceAndProject();
    const colId = columns[0]!.id;

    for (let i = 1; i <= 5; i++) {
      await createTask(owner.cookie, project.id, colId, `Pagination target item ${i}`);
    }

    const page1 = await app.request(`/api/projects/${project.id}/search?q=pagination&limit=2&offset=0`, {
      headers: { Cookie: owner.cookie },
    });
    expect(page1.status).toBe(200);
    const p1Data = await page1.json();
    expect(p1Data.total).toBe(5);
    expect(p1Data.limit).toBe(2);
    expect(p1Data.offset).toBe(0);
    expect(p1Data.tasks).toHaveLength(2);

    const page2 = await app.request(`/api/projects/${project.id}/search?q=pagination&limit=2&offset=2`, {
      headers: { Cookie: owner.cookie },
    });
    expect(page2.status).toBe(200);
    const p2Data = await page2.json();
    expect(p2Data.total).toBe(5);
    expect(p2Data.tasks).toHaveLength(2);

    // Ensure no overlap between pages
    const ids1 = new Set(p1Data.tasks.map((t: any) => t.id));
    for (const t of p2Data.tasks) {
      expect(ids1.has(t.id)).toBe(false);
    }

    // Out-of-range offset: tasks=[] but total must still equal 5
    const outOfRange = await app.request(`/api/projects/${project.id}/search?q=pagination&limit=2&offset=20`, {
      headers: { Cookie: owner.cookie },
    });
    expect(outOfRange.status).toBe(200);
    const oorData = await outOfRange.json();
    expect(oorData).toEqual({
      tasks: [],
      total: 5,
      limit: 2,
      offset: 20,
    });
  });

  it("11-12. validates missing/oversized q, invalid project ID, limit, and offset", async () => {
    const { owner, project } = await setupWorkspaceAndProject();

    // Missing q
    const missingQ = await app.request(`/api/projects/${project.id}/search`, {
      headers: { Cookie: owner.cookie },
    });
    expect(missingQ.status).toBe(400);
    expect((await missingQ.json()).error.code).toBe("VALIDATION_ERROR");

    // Oversized q (> 200 chars after trim)
    const oversizedQ = await app.request(
      `/api/projects/${project.id}/search?q=${"a".repeat(201)}`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(oversizedQ.status).toBe(400);
    expect((await oversizedQ.json()).error.code).toBe("VALIDATION_ERROR");

    // Exactly 200 chars after trimming padded whitespace succeeds
    const exactMaxQ = await app.request(
      `/api/projects/${project.id}/search?q=${encodeURIComponent(`  ${"a".repeat(200)}  `)}`,
      { headers: { Cookie: owner.cookie } }
    );
    expect(exactMaxQ.status).toBe(200);

    // Invalid project ID
    const badProjectId = await app.request(`/api/projects/not-a-uuid/search?q=test`, {
      headers: { Cookie: owner.cookie },
    });
    expect(badProjectId.status).toBe(400);
    expect((await badProjectId.json()).error.code).toBe("VALIDATION_ERROR");

    // Invalid limits
    for (const badLimit of ["0", "-1", "51", "abc", ""]) {
      const res = await app.request(
        `/api/projects/${project.id}/search?q=test&limit=${encodeURIComponent(badLimit)}`,
        { headers: { Cookie: owner.cookie } }
      );
      expect(res.status, `Expected limit='${badLimit}' to return 400`).toBe(400);
      expect((await res.json()).error.code).toBe("VALIDATION_ERROR");
    }

    // Invalid offsets
    for (const badOffset of ["-1", "abc", "", "99999999999999999"]) {
      const res = await app.request(
        `/api/projects/${project.id}/search?q=test&offset=${encodeURIComponent(badOffset)}`,
        { headers: { Cookie: owner.cookie } }
      );
      expect(res.status, `Expected offset='${badOffset}' to return 400`).toBe(400);
      expect((await res.json()).error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("13. handles whitespace-only, stop-word-only, punctuation-only, and SQL-injection-shaped queries safely", async () => {
    const { owner, project, columns } = await setupWorkspaceAndProject();
    await createTask(owner.cookie, project.id, columns[0]!.id, "Alpha task", "Beta description");

    const edgeQueries = [
      "",
      "    \t ",
      "the and of or",
      "??? & | ! () : *",
      "'; DROP TABLE tasks; --",
      '"unclosed quote',
    ];

    for (const q of edgeQueries) {
      const res = await app.request(
        `/api/projects/${project.id}/search?q=${encodeURIComponent(q)}`,
        { headers: { Cookie: owner.cookie } }
      );
      expect(res.status, `Expected query '${q}' to return 200`).toBe(200);
      const data = await res.json();
      expect(data.tasks).toEqual([]);
      expect(data.total).toBe(0);
    }

    // Verify table and existing task remain untouched
    const verifyRes = await app.request(`/api/projects/${project.id}/search?q=alpha`, {
      headers: { Cookie: owner.cookie },
    });
    expect(verifyRes.status).toBe(200);
    expect((await verifyRes.json()).total).toBe(1);
  });

  it("14. reflects task title and description updates immediately", async () => {
    const { owner, project, columns } = await setupWorkspaceAndProject();
    const task = await createTask(
      owner.cookie,
      project.id,
      columns[0]!.id,
      "Original heading",
      "Legacy summary"
    );

    const patchRes = await app.request(`/api/tasks/${task.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: owner.cookie,
      },
      body: JSON.stringify({
        title: "Refactored heading",
        description: "Modern telemetry pipeline",
        expectedVersion: task.version,
      }),
    });
    expect(patchRes.status).toBe(200);

    // Old term no longer matches
    const oldRes = await app.request(`/api/projects/${project.id}/search?q=original`, {
      headers: { Cookie: owner.cookie },
    });
    expect(oldRes.status).toBe(200);
    expect((await oldRes.json()).total).toBe(0);

    // New terms match immediately
    const newRes = await app.request(`/api/projects/${project.id}/search?q=telemetry`, {
      headers: { Cookie: owner.cookie },
    });
    expect(newRes.status).toBe(200);
    const newData = await newRes.json();
    expect(newData.total).toBe(1);
    expect(newData.tasks[0].id).toBe(task.id);
  });

  it("15. enforces search-specific 429 RATE_LIMITED at the approved 30 req / 60s threshold independently per user and limiter", async () => {
    const rateLimitedApp = createApp({
      config: testEnv,
      auth: testAuth,
      db: testDb,
      csrf: { enabled: false },
      // Default search limiter enabled (30 requests / 60,000 ms)
    });

    const userA = await createAndLoginUser("Search RL User A", "search-rl-a@example.com");
    const userB = await createAndLoginUser("Search RL User B", "search-rl-b@example.com");

    const wsRes = await rateLimitedApp.request("/api/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: userA.cookie },
      body: JSON.stringify({ name: "RL Workspace" }),
    });
    const { workspace } = await wsRes.json();

    // Invite User B so both share access to the project
    const addMemberRes = await rateLimitedApp.request(`/api/workspaces/${workspace.id}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: userA.cookie },
      body: JSON.stringify({ email: "search-rl-b@example.com", role: "member" }),
    });
    expect(addMemberRes.status).toBe(200);

    const projRes = await rateLimitedApp.request(`/api/workspaces/${workspace.id}/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: userA.cookie },
      body: JSON.stringify({ name: "RL Project" }),
    });
    const { project } = await projRes.json();

    // Unauthenticated request returns 401 before rate limiter
    const unauthRes = await rateLimitedApp.request(`/api/projects/${project.id}/search?q=test`);
    expect(unauthRes.status).toBe(401);

    // User A executes exactly 30 search requests -> all 200 OK
    for (let i = 1; i <= 30; i++) {
      const res = await rateLimitedApp.request(`/api/projects/${project.id}/search?q=test`, {
        headers: { Cookie: userA.cookie },
      });
      expect(res.status, `Request #${i} for User A should succeed`).toBe(200);
    }

    // Request #31 for User A returns 429 RATE_LIMITED with exact search message
    const throttledRes = await rateLimitedApp.request(`/api/projects/${project.id}/search?q=test`, {
      headers: { Cookie: userA.cookie },
    });
    expect(throttledRes.status).toBe(429);
    const throttledBody = await throttledRes.json();
    expect(throttledBody).toEqual({
      error: {
        code: "RATE_LIMITED",
        message: "Too many search requests. Please try again later.",
        requestId: expect.any(String),
      },
    });
    expect(throttledRes.headers.get("X-Request-Id")).toBe(
      throttledBody.error.requestId
    );

    // User B remains unaffected by User A's rate limit
    const userBRes = await rateLimitedApp.request(`/api/projects/${project.id}/search?q=test`, {
      headers: { Cookie: userB.cookie },
    });
    expect(userBRes.status).toBe(200);

    // Workspace member addition limiter remains independent from User A's search budget
    const independentWsRes = await rateLimitedApp.request(`/api/workspaces/${workspace.id}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: userA.cookie },
      body: JSON.stringify({ email: "nonexistent-user@example.com", role: "member" }),
    });
    expect(independentWsRes.status).not.toBe(429);
  });

  it("16. M9.4: verifies idx_tasks_search GIN index compatibility via EXPLAIN (FORMAT JSON) with SET LOCAL enable_seqscan = off", async () => {
    const { owner, project, columns } = await setupWorkspaceAndProject();
    const colId = columns[0]!.id;

    await createTask(
      owner.cookie,
      project.id,
      colId,
      "Indexed search target",
      "Verify GIN expression match"
    );

    const collectPlanInfo = (rootPlan: any) => {
      const indexNames: string[] = [];
      const nodeTypes: string[] = [];
      const visitPlan = (node: any) => {
        if (!node || typeof node !== "object") return;
        if (typeof node["Node Type"] === "string") {
          nodeTypes.push(node["Node Type"]);
        }
        if (typeof node["Index Name"] === "string") {
          indexNames.push(node["Index Name"]);
        }
        if (Array.isArray(node.Plans)) {
          for (const child of node.Plans) {
            visitPlan(child);
          }
        }
      };
      visitPlan(rootPlan);
      return { indexNames, nodeTypes };
    };

    // 1. Direct expression-predicate check (isolated from single-row B-tree cost preference)
    const predicateExplain = await testSqlClient.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      const rows = await tx`
        EXPLAIN (FORMAT JSON)
        SELECT "id"
        FROM "tasks"
        WHERE to_tsvector('english', "tasks"."title" || ' ' || "tasks"."description") @@ websearch_to_tsquery('english', ${"indexed"})
      `;
      return rows[0]?.["QUERY PLAN"];
    });

    expect(Array.isArray(predicateExplain)).toBe(true);
    const predInfo = collectPlanInfo(predicateExplain[0]?.Plan);
    expect(predInfo.indexNames).toContain("idx_tasks_search");
    expect(predInfo.nodeTypes).toContain("Bitmap Index Scan");

    // 2. Full SearchService query check under realistic project cardinality (200 filler rows + ANALYZE)
    const fillerTasks = Array.from({ length: 200 }, (_, i) => ({
      projectId: project.id,
      columnId: colId,
      title: `Filler workload item ${i}`,
      description: `Routine background work batch ${i}`,
      createdBy: owner.user.id,
      rankKey: `0|fill${String(i).padStart(4, "0")}:`,
      version: 1,
    }));
    await testDb.insert(tasks).values(fillerTasks);
    await testSqlClient`ANALYZE tasks`;

    const fullQueryExplain = await testSqlClient.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      const rows = await tx`
        EXPLAIN (FORMAT JSON)
        SELECT "id", "project_id", "column_id", "title", "description", "created_by", "assignee_id", "rank_key", "version", "due_date", "created_at", "updated_at", "archived_at"
        FROM "tasks"
        WHERE "tasks"."project_id" = ${project.id}
          AND "tasks"."archived_at" IS NULL
          AND to_tsvector('english', "tasks"."title" || ' ' || "tasks"."description") @@ websearch_to_tsquery('english', ${"indexed"})
        ORDER BY
          ts_rank(to_tsvector('english', "tasks"."title" || ' ' || "tasks"."description"), websearch_to_tsquery('english', ${"indexed"})) DESC,
          "tasks"."updated_at" DESC,
          "tasks"."id" ASC
        LIMIT 20 OFFSET 0
      `;
      return rows[0]?.["QUERY PLAN"];
    });

    expect(Array.isArray(fullQueryExplain)).toBe(true);
    const fullInfo = collectPlanInfo(fullQueryExplain[0]?.Plan);
    expect(fullInfo.indexNames).toContain("idx_tasks_search");
    expect(fullInfo.nodeTypes.some((t) => t === "Bitmap Index Scan" || t === "Index Scan")).toBe(true);
  });
});
