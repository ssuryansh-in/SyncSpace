import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { createRateLimiter } from "../../src/middleware/rate-limit.js";
import { createRequestIdMiddleware } from "../../src/middleware/request-id.js";

function createMockAuth(getUserId: () => string | null) {
  return {
    api: {
      getSession: async () => {
        const userId = getUserId();
        if (!userId) {
          return null;
        }
        return {
          user: {
            id: userId,
            email: `${userId}@example.com`,
            name: `User ${userId}`,
            emailVerified: true,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          session: {
            id: `sess-${userId}`,
            userId,
            token: "mock-session-token",
            expiresAt: new Date(Date.now() + 60_000),
          },
        };
      },
    },
    handler: async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  } as any;
}

describe("Rate Limiter & Comment Rate Limiting (M10 Stage 4)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("createRateLimiter Unit Behavior", () => {
    it("allows up to max requests and blocks excess with 429, requestId, neutral default message, and Retry-After", async () => {
      const windowMs = 15_000;
      const app = new Hono();
      app.use("*", createRequestIdMiddleware());
      app.use("*", async (c, next) => {
        c.set("user", {
          id: "user-1",
          email: "user-1@example.com",
          name: "User 1",
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        await next();
      });
      app.get(
        "/limited",
        createRateLimiter({ windowMs, max: 2 }),
        (c) => c.json({ ok: true }, 200)
      );

      expect((await app.request("/limited")).status).toBe(200);
      expect((await app.request("/limited")).status).toBe(200);

      const blocked = await app.request("/limited");
      expect(blocked.status).toBe(429);

      const retryAfterRaw = blocked.headers.get("Retry-After");
      expect(retryAfterRaw).toMatch(/^\d+$/);
      const retryAfter = Number(retryAfterRaw);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(Math.ceil(windowMs / 1000));

      const body = await blocked.json();
      expect(body).toEqual({
        error: {
          code: "RATE_LIMITED",
          message: "Too many requests. Please try again later.",
          requestId: expect.any(String),
        },
      });
      expect(blocked.headers.get("X-Request-Id")).toBe(body.error.requestId);
    });

    it("isolates quotas per authenticated user.id", async () => {
      let currentUserId = "user-a";
      const app = new Hono();
      app.use("*", createRequestIdMiddleware());
      app.use("*", async (c, next) => {
        c.set("user", {
          id: currentUserId,
          email: `${currentUserId}@example.com`,
          name: currentUserId,
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        await next();
      });
      app.get(
        "/limited",
        createRateLimiter({ windowMs: 60_000, max: 2 }),
        (c) => c.json({ ok: true }, 200)
      );

      expect((await app.request("/limited")).status).toBe(200);
      expect((await app.request("/limited")).status).toBe(200);
      expect((await app.request("/limited")).status).toBe(429);

      currentUserId = "user-b";
      expect((await app.request("/limited")).status).toBe(200);
    });

    it("resets quota after the sliding window elapses", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-06T12:00:00.000Z"));

      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("user", {
          id: "user-timer",
          email: "timer@example.com",
          name: "Timer",
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        await next();
      });
      app.get(
        "/limited",
        createRateLimiter({ windowMs: 10_000, max: 2 }),
        (c) => c.json({ ok: true }, 200)
      );

      expect((await app.request("/limited")).status).toBe(200);
      vi.advanceTimersByTime(2_000);
      expect((await app.request("/limited")).status).toBe(200);

      const blocked = await app.request("/limited");
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("Retry-After")).toBe("8");

      vi.advanceTimersByTime(8_000);
      expect((await app.request("/limited")).status).toBe(200);
    });

    it("bypasses throttling when enabled is false", async () => {
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("user", {
          id: "user-bypass",
          email: "bypass@example.com",
          name: "Bypass",
          emailVerified: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        await next();
      });
      app.get(
        "/limited",
        createRateLimiter({ enabled: false, max: 1, windowMs: 60_000 }),
        (c) => c.json({ ok: true }, 200)
      );

      for (let i = 0; i < 5; i++) {
        expect((await app.request("/limited")).status).toBe(200);
      }
    });
  });

  describe("App-Level Comment Rate Limit Wiring", () => {
    const strictUntouchedDb = new Proxy(
      {},
      {
        get() {
          throw new Error("DB should not be touched during validation or rate limit rejection");
        },
      }
    ) as any;

    it("enforces commentRateLimit on POST /api/tasks/:taskId/comments without throttling GET comments", async () => {
      const app = createApp({
        db: strictUntouchedDb,
        auth: createMockAuth(() => "commenter-1"),
        csrf: { enabled: false },
        commentRateLimit: { max: 2, windowMs: 60_000 },
      });

      // GET /:taskId/comments does not consume or hit commentRateLimit
      for (let i = 0; i < 5; i++) {
        const getRes = await app.request("/api/tasks/not-a-uuid/comments");
        expect(getRes.status).toBe(400);
      }

      // First two POST comment mutations pass rate limiter (rejected cleanly on UUID validation)
      expect(
        (
          await app.request("/api/tasks/not-a-uuid/comments", {
            method: "POST",
          })
        ).status
      ).toBe(400);
      expect(
        (
          await app.request("/api/tasks/not-a-uuid/comments", {
            method: "POST",
          })
        ).status
      ).toBe(400);

      // 3rd POST triggers 429 before route handler validation or DB access
      const throttled = await app.request("/api/tasks/not-a-uuid/comments", {
        method: "POST",
      });
      expect(throttled.status).toBe(429);

      const retryAfter = Number(throttled.headers.get("Retry-After"));
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(60);

      const body = await throttled.json();
      expect(body).toEqual({
        error: {
          code: "RATE_LIMITED",
          message: "Too many comment requests. Please try again later.",
          requestId: expect.any(String),
        },
      });
      expect(throttled.headers.get("X-Request-Id")).toBe(body.error.requestId);
    });

    it("enforces commentRateLimit on DELETE /api/comments/:commentId", async () => {
      const app = createApp({
        db: strictUntouchedDb,
        auth: createMockAuth(() => "deleter-1"),
        csrf: { enabled: false },
        commentRateLimit: { max: 2, windowMs: 30_000 },
      });

      expect(
        (
          await app.request("/api/comments/not-a-uuid", {
            method: "DELETE",
          })
        ).status
      ).toBe(400);
      expect(
        (
          await app.request("/api/comments/not-a-uuid", {
            method: "DELETE",
          })
        ).status
      ).toBe(400);

      const throttled = await app.request("/api/comments/not-a-uuid", {
        method: "DELETE",
      });
      expect(throttled.status).toBe(429);

      const retryAfter = Number(throttled.headers.get("Retry-After"));
      expect(Number.isInteger(retryAfter)).toBe(true);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(30);

      const body = await throttled.json();
      expect(body).toEqual({
        error: {
          code: "RATE_LIMITED",
          message: "Too many comment requests. Please try again later.",
          requestId: expect.any(String),
        },
      });
      expect(throttled.headers.get("X-Request-Id")).toBe(body.error.requestId);
    });

    it("disables commentRateLimit when rateLimit.enabled is false unless commentRateLimit overrides it", async () => {
      const disabledApp = createApp({
        db: strictUntouchedDb,
        auth: createMockAuth(() => "burst-user"),
        csrf: { enabled: false },
        rateLimit: { enabled: false },
      });

      for (let i = 0; i < 35; i++) {
        const res = await disabledApp.request("/api/tasks/not-a-uuid/comments", {
          method: "POST",
        });
        expect(res.status).toBe(400);
      }

      const overrideApp = createApp({
        db: strictUntouchedDb,
        auth: createMockAuth(() => "override-user"),
        csrf: { enabled: false },
        rateLimit: { enabled: false },
        commentRateLimit: { enabled: true, max: 2, windowMs: 60_000 },
      });

      expect(
        (
          await overrideApp.request("/api/tasks/not-a-uuid/comments", {
            method: "POST",
          })
        ).status
      ).toBe(400);
      expect(
        (
          await overrideApp.request("/api/tasks/not-a-uuid/comments", {
            method: "POST",
          })
        ).status
      ).toBe(400);
      expect(
        (
          await overrideApp.request("/api/tasks/not-a-uuid/comments", {
            method: "POST",
          })
        ).status
      ).toBe(429);
    });

    it("exposes Retry-After and X-Request-Id alongside ACAO when allowlisted Origin triggers 429", async () => {
      const app = createApp({
        db: strictUntouchedDb,
        auth: createMockAuth(() => "cors-429-user"),
        allowedOrigins: "http://localhost:3000",
        csrf: { enabled: false },
        commentRateLimit: { max: 1, windowMs: 45_000 },
      });

      const first = await app.request("/api/tasks/not-a-uuid/comments", {
        method: "POST",
        headers: { Origin: "http://localhost:3000" },
      });
      expect(first.status).toBe(400);

      const throttled = await app.request("/api/tasks/not-a-uuid/comments", {
        method: "POST",
        headers: { Origin: "http://localhost:3000" },
      });
      expect(throttled.status).toBe(429);
      expect(throttled.headers.get("Access-Control-Allow-Origin")).toBe(
        "http://localhost:3000"
      );
      expect(throttled.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      expect(throttled.headers.get("Access-Control-Expose-Headers")).toContain(
        "Retry-After"
      );
      expect(throttled.headers.get("Access-Control-Expose-Headers")).toContain(
        "X-Request-Id"
      );
      expect(throttled.headers.get("Retry-After")).toMatch(/^\d+$/);
    });
  });
});
