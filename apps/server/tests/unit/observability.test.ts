import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { createRequestIdMiddleware } from "../../src/middleware/request-id.js";
import {
  createLogger,
  redactSensitive,
  type LogLevel,
} from "../../src/utils/logger.js";

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createCapturedLogger(env = "production") {
  const entries: Array<{ level: LogLevel; line: string; parsed: Record<string, unknown> }> = [];
  const logger = createLogger({
    env,
    sink: (line, level) => {
      entries.push({
        level,
        line,
        parsed: JSON.parse(line) as Record<string, unknown>,
      });
    },
  });
  return { logger, entries };
}

function createMockAuth(userId: string | null = null) {
  return {
    api: {
      getSession: async () =>
        userId
          ? {
              user: {
                id: userId,
                email: `${userId}@example.com`,
                name: "Test Actor",
                emailVerified: true,
                createdAt: new Date(),
                updatedAt: new Date(),
              },
              session: {
                id: "sess-1",
                userId,
                token: "super-secret-session-token",
                expiresAt: new Date(Date.now() + 60_000),
              },
            }
          : null,
    },
    handler: async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  } as any;
}

describe("Observability: Request ID, Error Envelopes & Structured Logger (M10 Stage 3)", () => {
  it("generates a valid UUIDv4 X-Request-Id when inbound header is absent and echoes it", async () => {
    const { logger, entries } = createCapturedLogger();
    const app = createApp({
      db: {} as any,
      auth: createMockAuth(null),
      logger,
      allowedOrigins: "http://localhost:3000",
      checkDb: async () => ({ ok: true }),
      config: {
        NODE_ENV: "test",
        PORT: 4000,
        HOST: "127.0.0.1",
        DB_POOL_MAX: 10,
        ALLOWED_ORIGINS: "http://localhost:3000",
        WS_MAX_CONNECTIONS: 1000,
        EMAIL_FROM: "SyncSpace <noreply@syncspace.dev>",
      },
    });

    const res = await app.request("/health");
    expect(res.status).toBe(200);

    const requestId = res.headers.get("X-Request-Id");
    expect(requestId).toMatch(UUID_V4_REGEX);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.parsed["requestId"]).toBe(requestId);
  });

  it("accepts valid inbound X-Request-Id and propagates it to response header, error envelope, and logs", async () => {
    const { logger, entries } = createCapturedLogger();
    const app = createApp({
      db: {} as any,
      auth: createMockAuth(null),
      logger,
      allowedOrigins: "http://localhost:3000",
    });

    const validIds = [
      "req_trace-01.abc",
      "  trimmed.request-id_99  ",
      "a".repeat(128),
    ];

    for (const rawId of validIds) {
      const expectedId = rawId.trim();
      const res = await app.request("/missing-route-check", {
        headers: { "X-Request-Id": rawId },
      });

      expect(res.status).toBe(404);
      expect(res.headers.get("X-Request-Id")).toBe(expectedId);
      const body = await res.json();
      expect(body).toEqual({
        error: {
          code: "NOT_FOUND",
          message: "Route not found",
          requestId: expectedId,
        },
      });
    }

    expect(entries).toHaveLength(3);
    expect(entries.map((e) => e.parsed["requestId"])).toEqual(
      validIds.map((id) => id.trim())
    );
  });

  it("rejects and replaces invalid inbound X-Request-Id values including CRLF and script payloads", async () => {
    const { logger, entries } = createCapturedLogger();
    const app = createApp({
      db: {} as any,
      auth: createMockAuth(null),
      logger,
      allowedOrigins: "http://localhost:3000",
    });

    const invalidHttpIds = [
      "",
      "   ",
      "a".repeat(129),
      "has spaces",
      "<script>alert(1)</script>",
      "bad/slash?query=1",
    ];

    for (const badId of invalidHttpIds) {
      const res = await app.request("/missing-check", {
        headers: { "X-Request-Id": badId },
      });
      const echoed = res.headers.get("X-Request-Id");
      expect(echoed).toMatch(UUID_V4_REGEX);
      expect(echoed).not.toBe(badId.trim());

      const body = await res.json();
      expect(body.error.requestId).toBe(echoed);
    }

    expect(entries).toHaveLength(invalidHttpIds.length);

    // Explicitly verify CRLF/LF rejection even when headers bypass Fetch validation
    for (const crlfId of ["req\r\nevil", "req\nevil", "req-trailing\r\n"]) {
      const middleware = createRequestIdMiddleware();
      const store = new Map<string, unknown>();
      const fakeCtx = {
        req: { header: () => crlfId },
        res: new Response("ok", { status: 200 }),
        set: (k: string, v: unknown) => store.set(k, v),
        get: (k: string) => store.get(k),
      } as any;

      await middleware(fakeCtx, async () => {});
      const generated = store.get("requestId") as string;
      expect(generated).toMatch(UUID_V4_REGEX);
      expect(generated).not.toContain("\r");
      expect(generated).not.toContain("\n");
      expect(fakeCtx.res.headers.get("X-Request-Id")).toBe(generated);
    }
  });

  it("attaches X-Request-Id safely to immutable Response instances", async () => {
    const app = new Hono();
    app.use("*", createRequestIdMiddleware());
    app.get("/redirect", () => Response.redirect("http://localhost:3000/next", 302));

    const res = await app.request("/redirect", {
      headers: { "X-Request-Id": "immutable-header-trace-1" },
    });

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("http://localhost:3000/next");
    expect(res.headers.get("X-Request-Id")).toBe("immutable-header-trace-1");
  });

  it("includes matching requestId in JSON error envelopes across 404, 500, 403 (CORS & CSRF), 401, 400, 429, and 503", async () => {
    const { logger } = createCapturedLogger();
    const traceId = "trace-all-errors-001";

    // Unauthenticated app for 404, 500, 403 CORS preflight, 403 CSRF, 401, 503
    const unauthApp = createApp({
      db: {} as any,
      auth: createMockAuth(null),
      logger,
      allowedOrigins: "http://localhost:3000",
      checkDb: async () => ({ ok: false, error: "Connection refused" }),
      isShuttingDown: () => false,
    });
    unauthApp.get("/api/test-boom", () => {
      throw new Error("Boom");
    });

    const res404 = await unauthApp.request("/no-such-endpoint", {
      headers: { "X-Request-Id": traceId },
    });
    expect(res404.status).toBe(404);
    expect(res404.headers.get("X-Request-Id")).toBe(traceId);
    expect(await res404.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Route not found",
        requestId: traceId,
      },
    });

    const res500 = await unauthApp.request("/api/test-boom", {
      headers: { "X-Request-Id": traceId },
    });
    expect(res500.status).toBe(500);
    expect(res500.headers.get("X-Request-Id")).toBe(traceId);
    expect(await res500.json()).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        requestId: traceId,
      },
    });

    const res403Cors = await unauthApp.request("/api/workspaces", {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example.com",
        "Access-Control-Request-Method": "POST",
        "X-Request-Id": traceId,
      },
    });
    expect(res403Cors.status).toBe(403);
    expect(res403Cors.headers.get("X-Request-Id")).toBe(traceId);
    expect(await res403Cors.json()).toEqual({
      error: {
        code: "FORBIDDEN",
        message: "Origin not allowed",
        requestId: traceId,
      },
    });

    const res403Csrf = await unauthApp.request("/api/workspaces", {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
        "Content-Type": "application/json",
        "X-Request-Id": traceId,
      },
      body: JSON.stringify({ name: "Workspace" }),
    });
    expect(res403Csrf.status).toBe(403);
    expect(res403Csrf.headers.get("X-Request-Id")).toBe(traceId);
    expect(await res403Csrf.json()).toEqual({
      error: {
        code: "FORBIDDEN",
        message: "Missing or invalid CSRF header",
        requestId: traceId,
      },
    });

    const res401 = await unauthApp.request("/api/workspaces", {
      headers: { "X-Request-Id": traceId },
    });
    expect(res401.status).toBe(401);
    expect(res401.headers.get("X-Request-Id")).toBe(traceId);
    expect(await res401.json()).toEqual({
      error: {
        code: "UNAUTHENTICATED",
        message: "Authentication required",
        requestId: traceId,
      },
    });

    const res503 = await unauthApp.request("/ready", {
      headers: { "X-Request-Id": traceId },
    });
    expect(res503.status).toBe(503);
    expect(res503.headers.get("X-Request-Id")).toBe(traceId);
    expect(await res503.json()).toEqual({
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "Database unreachable",
        requestId: traceId,
      },
    });

    // Authenticated app for 400 validation & 429 rate limit
    const authApp = createApp({
      db: {} as any,
      auth: createMockAuth("actor-1"),
      logger,
      allowedOrigins: "http://localhost:3000",
      searchRateLimit: { enabled: true, max: 1, windowMs: 60_000 },
    });

    const res400 = await authApp.request("/api/projects/not-a-uuid/board", {
      headers: { "X-Request-Id": traceId },
    });
    expect(res400.status).toBe(400);
    expect(res400.headers.get("X-Request-Id")).toBe(traceId);
    expect(await res400.json()).toEqual({
      error: {
        code: "VALIDATION_ERROR",
        message: "Invalid project ID",
        requestId: traceId,
      },
    });

    // Request 1 consumes quota with invalid query -> 400 (without hitting DB)
    const resQuota1 = await authApp.request(
      "/api/projects/11111111-1111-4111-8111-111111111111/search?limit=0",
      { headers: { "X-Request-Id": traceId } }
    );
    expect(resQuota1.status).toBe(400);

    // Request 2 exceeds search rate limit -> 429
    const res429 = await authApp.request(
      "/api/projects/11111111-1111-4111-8111-111111111111/search?q=ok",
      { headers: { "X-Request-Id": traceId } }
    );
    expect(res429.status).toBe(429);
    expect(res429.headers.get("X-Request-Id")).toBe(traceId);
    expect(await res429.json()).toEqual({
      error: {
        code: "RATE_LIMITED",
        message: "Too many search requests. Please try again later.",
        requestId: traceId,
      },
    });
  });

  it("emits structured JSON request logs with exact metadata and strips query strings", async () => {
    const { logger, entries } = createCapturedLogger();
    const projectId = "11111111-1111-4111-8111-111111111111";
    const auth = createMockAuth("user-42");

    const app = createApp({
      db: {} as any,
      auth,
      logger,
      allowedOrigins: "http://localhost:3000",
    });

    // Success route with authenticated actor & projectId in path + sensitive query params
    app.get("/api/projects/:projectId/probe", (c) => {
      c.set("user", {
        id: "user-42",
        email: "actor@example.com",
        name: "Actor",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      return c.json({ ok: true }, 200);
    });

    const okRes = await app.request(
      `/api/projects/${projectId}/probe?q=confidential-search&token=secretQueryToken`,
      { headers: { "X-Request-Id": "log-ok-1" } }
    );
    expect(okRes.status).toBe(200);

    // Error 400 on real route with auth middleware populating user and query string absent from path
    const warnRes = await app.request(
      `/api/projects/${projectId}/search?limit=0&token=secretQueryToken`,
      { headers: { "X-Request-Id": "log-warn-1" } }
    );
    expect(warnRes.status).toBe(400);

    expect(entries).toHaveLength(2);

    const okEntry = entries[0]!;
    expect(okEntry.level).toBe("info");
    expect(okEntry.parsed).toMatchObject({
      timestamp: expect.any(String),
      level: "info",
      requestId: "log-ok-1",
      method: "GET",
      path: `/api/projects/${projectId}/probe`,
      operation: `GET /api/projects/${projectId}/probe`,
      status: 200,
      actorId: "user-42",
      projectId,
      outcome: "success",
      errorCode: null,
    });
    expect(typeof okEntry.parsed["durationMs"]).toBe("number");
    expect(okEntry.parsed["durationMs"] as number).toBeGreaterThanOrEqual(0);
    expect(okEntry.line).not.toContain("confidential-search");
    expect(okEntry.line).not.toContain("secretQueryToken");

    const warnEntry = entries[1]!;
    expect(warnEntry.level).toBe("warn");
    expect(warnEntry.parsed).toMatchObject({
      timestamp: expect.any(String),
      level: "warn",
      requestId: "log-warn-1",
      method: "GET",
      path: `/api/projects/${projectId}/search`,
      operation: `GET /api/projects/${projectId}/search`,
      status: 400,
      actorId: "user-42",
      projectId,
      outcome: "error",
      errorCode: "VALIDATION_ERROR",
    });
    expect(warnEntry.line).not.toContain("secretQueryToken");
  });

  it("redacts sensitive keys, credential URLs, Bearer tokens, nested structures, arrays, cycles, and deep objects", () => {
    const circular: Record<string, unknown> = {
      safe: "keep-me",
      token: "raw-token-value",
    };
    circular["self"] = circular;

    // Deep nested structure beyond depth 8
    let deep: Record<string, unknown> = { secret: "deep-secret", value: "leaf" };
    for (let i = 0; i < 10; i++) {
      deep = { child: deep };
    }

    const input = {
      cookie: "sid=abc123",
      "Set-Cookie": "sid=xyz; HttpOnly",
      Authorization: "Bearer super.jwt.token",
      password: "my-password",
      passwd: "alt-password",
      secret: "top-secret",
      token: "tok-123",
      session_token: "sess-tok",
      apiKey: "key-123",
      RESEND_API_KEY: "re_12345",
      better_auth_secret: "ba-secret",
      database_url: "postgres://u:p@localhost:5432/syncspace",
      testDatabaseUrl: "postgres://tu:tp@localhost:5432/syncspace_test",
      commentBody: "Sensitive user comment body",
      nested: {
        headers: {
          authorization: "Bearer nested-bearer",
          safeHeader: "application/json",
        },
        items: [
          { api_key: "arr-key", label: "ok" },
          "Connecting to postgresql://admin:myPass123@db.internal:5432/prod failed with Bearer abc_123.xyz",
        ],
      },
      circular,
      deep,
    };

    const sanitized = redactSensitive(input) as any;

    expect(sanitized.cookie).toBe("[REDACTED]");
    expect(sanitized["Set-Cookie"]).toBe("[REDACTED]");
    expect(sanitized.Authorization).toBe("[REDACTED]");
    expect(sanitized.password).toBe("[REDACTED]");
    expect(sanitized.passwd).toBe("[REDACTED]");
    expect(sanitized.secret).toBe("[REDACTED]");
    expect(sanitized.token).toBe("[REDACTED]");
    expect(sanitized.session_token).toBe("[REDACTED]");
    expect(sanitized.apiKey).toBe("[REDACTED]");
    expect(sanitized.RESEND_API_KEY).toBe("[REDACTED]");
    expect(sanitized.better_auth_secret).toBe("[REDACTED]");
    expect(sanitized.database_url).toBe("[REDACTED]");
    expect(sanitized.testDatabaseUrl).toBe("[REDACTED]");
    expect(sanitized.commentBody).toBe("[REDACTED]");

    expect(sanitized.nested.headers.authorization).toBe("[REDACTED]");
    expect(sanitized.nested.headers.safeHeader).toBe("application/json");
    expect(sanitized.nested.items[0]).toEqual({
      api_key: "[REDACTED]",
      label: "ok",
    });
    expect(sanitized.nested.items[1]).toBe(
      "Connecting to postgres://[REDACTED]@db.internal:5432/prod failed with Bearer [REDACTED]"
    );

    expect(sanitized.circular.safe).toBe("keep-me");
    expect(sanitized.circular.token).toBe("[REDACTED]");
    expect(sanitized.circular.self).toBe("[Circular]");

    // Serializing sanitized output must succeed cleanly and never leak deep secrets
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain("deep-secret");
    expect(serialized).not.toContain("myPass123");
    expect(serialized).not.toContain("abc_123.xyz");
  });

  it("logs sanitized metadata for unhandled 500 errors and returns generic error envelope without leaks", async () => {
    const { logger, entries } = createCapturedLogger();
    const app = createApp({
      db: {} as any,
      auth: createMockAuth("actor-500"),
      logger,
      allowedOrigins: "http://localhost:3000",
    });

    app.get("/api/projects/:projectId/explode", (c) => {
      c.set("user", {
        id: "actor-500",
        email: "boom@example.com",
        name: "Boom",
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      throw new Error(
        "Failed query on postgres://syncuser:UltraSecret99@localhost:5432/syncspace with Bearer eyJ.secret.jwt"
      );
    });

    const projectId = "22222222-2222-4222-8222-222222222222";
    const res = await app.request(`/api/projects/${projectId}/explode`, {
      headers: { "X-Request-Id": "boom-trace-500" },
    });

    expect(res.status).toBe(500);
    expect(res.headers.get("X-Request-Id")).toBe("boom-trace-500");

    const body = await res.json();
    expect(body).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        requestId: "boom-trace-500",
      },
    });

    const bodyText = JSON.stringify(body);
    expect(bodyText).not.toContain("UltraSecret99");
    expect(bodyText).not.toContain("postgres://");
    expect(bodyText).not.toContain("stack");

    // 1. app.onError emits server.unhandled_error with redacted message
    // 2. requestLogger emits http.request at error level
    const errorEntries = entries.filter((e) => e.level === "error");
    expect(errorEntries).toHaveLength(2);

    const unhandledEntry = errorEntries.find(
      (e) => e.parsed["event"] === "server.unhandled_error"
    );
    expect(unhandledEntry).toBeDefined();
    expect(unhandledEntry!.parsed).toMatchObject({
      level: "error",
      requestId: "boom-trace-500",
      method: "GET",
      path: `/api/projects/${projectId}/explode`,
      actorId: "actor-500",
      errorCode: "INTERNAL_ERROR",
      errorName: "Error",
      errorMessage:
        "Failed query on postgres://[REDACTED]@localhost:5432/syncspace with Bearer [REDACTED]",
    });
    expect(unhandledEntry!.parsed["stack"]).toBeUndefined();
    expect(unhandledEntry!.line).not.toContain("UltraSecret99");
    expect(unhandledEntry!.line).not.toContain("eyJ.secret.jwt");

    const requestLogEntry = errorEntries.find(
      (e) => e.parsed["event"] === "http.request"
    );
    expect(requestLogEntry).toBeDefined();
    expect(requestLogEntry!.parsed).toMatchObject({
      level: "error",
      requestId: "boom-trace-500",
      method: "GET",
      path: `/api/projects/${projectId}/explode`,
      status: 500,
      actorId: "actor-500",
      projectId,
      outcome: "error",
      errorCode: "INTERNAL_ERROR",
    });
  });

  it("suppresses stdout/stderr output by default in test env unless custom sink or enabled=true is set", () => {
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    try {
      const silentTestLogger = createLogger({ env: "test" });
      silentTestLogger.info({ msg: "should stay quiet" });
      silentTestLogger.error({ msg: "should also stay quiet" });

      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(stderrSpy).not.toHaveBeenCalled();

      const explicitEnabledLogger = createLogger({ env: "test", enabled: true });
      explicitEnabledLogger.info({ event: "enabled.info", password: "secret" });
      explicitEnabledLogger.error({ event: "enabled.error" });

      expect(stdoutSpy).toHaveBeenCalledTimes(1);
      expect(stderrSpy).toHaveBeenCalledTimes(1);
      const writtenInfo = String(stdoutSpy.mock.calls[0]![0]);
      expect(writtenInfo.endsWith("\n")).toBe(true);
      expect(JSON.parse(writtenInfo.trim())).toMatchObject({
        level: "info",
        event: "enabled.info",
        password: "[REDACTED]",
      });
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });
});
