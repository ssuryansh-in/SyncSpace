import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";

describe("HTTP CSRF & Origin Protection Middleware (M10 Stage 2)", () => {
  const originalAllowedOrigins = process.env["ALLOWED_ORIGINS"];

  afterEach(() => {
    if (originalAllowedOrigins === undefined) {
      delete process.env["ALLOWED_ORIGINS"];
    } else {
      process.env["ALLOWED_ORIGINS"] = originalAllowedOrigins;
    }
  });

  function buildTestApp(options?: {
    allowedOrigins?: Set<string> | string[] | string | undefined;
    csrfEnabled?: boolean | undefined;
    nodeEnv?: "development" | "production" | "test";
  }) {
    const authHandlerSpy = async () =>
      new Response(JSON.stringify({ authHandled: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const mockAuth = {
      api: {
        getSession: async () => null,
      },
      handler: authHandlerSpy,
    } as any;

    const app = createApp({
      db: {} as any,
      auth: mockAuth,
      allowedOrigins: options?.allowedOrigins,
      ...(options?.csrfEnabled !== undefined
        ? { csrf: { enabled: options.csrfEnabled } }
        : {}),
      config: {
        NODE_ENV: options?.nodeEnv ?? "test",
        PORT: 4000,
        HOST: "127.0.0.1",
        DB_POOL_MAX: 10,
        ALLOWED_ORIGINS: "http://localhost:3000",
        WS_MAX_CONNECTIONS: 1000,
        EMAIL_FROM: "SyncSpace <noreply@syncspace.dev>",
      },
    });

    app.get("/api/test-safe", (c) => c.json({ ok: true }));
    app.post("/api/test-mutate", (c) => c.json({ mutated: true }, 200));
    app.patch("/api/test-mutate", (c) => c.json({ mutated: true }, 200));
    app.put("/api/test-mutate", (c) => c.json({ mutated: true }, 200));
    app.delete("/api/test-mutate", (c) => c.json({ mutated: true }, 200));

    return app;
  }

  it("allows safe methods (GET, HEAD, OPTIONS) on /api/* without Origin or X-SyncSpace-CSRF", async () => {
    const app = buildTestApp();

    const getRes = await app.request("/api/test-safe", { method: "GET" });
    expect(getRes.status).toBe(200);

    const headRes = await app.request("/api/test-safe", { method: "HEAD" });
    expect(headRes.status).toBe(200);

    // Non-preflight OPTIONS (no Access-Control-Request-Method) is treated as safe by CSRF middleware
    const optionsRes = await app.request("/api/test-safe", {
      method: "OPTIONS",
    });
    expect(optionsRes.status).not.toBe(403);
  });

  it("allows non-safe methods (POST, PATCH, PUT, DELETE) with allowlisted Origin, X-SyncSpace-CSRF: 1, and allowed Sec-Fetch-Site", async () => {
    const app = buildTestApp();

    const allowedFetchSites = [undefined, "same-origin", "same-site", "none"];
    const methods = ["POST", "PATCH", "PUT", "DELETE"] as const;

    for (const method of methods) {
      for (const secFetchSite of allowedFetchSites) {
        const res = await app.request("/api/test-mutate", {
          method,
          headers: {
            Origin: "http://localhost:3000",
            "X-SyncSpace-CSRF": "1",
            ...(secFetchSite ? { "Sec-Fetch-Site": secFetchSite } : {}),
          },
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ mutated: true });
      }
    }

    // Verify real auth-protected endpoints pass CSRF and reach 401 UNAUTHENTICATED
    const authTargets = [
      { method: "POST", path: "/api/workspaces" },
      {
        method: "PATCH",
        path: "/api/tasks/00000000-0000-0000-0000-000000000001",
      },
      {
        method: "DELETE",
        path: "/api/comments/00000000-0000-0000-0000-000000000001",
      },
    ];
    for (const target of authTargets) {
      const authGatedRes = await app.request(target.path, {
        method: target.method,
        headers: {
          Origin: "http://localhost:3000",
          "X-SyncSpace-CSRF": "1",
          "Sec-Fetch-Site": "same-site",
        },
      });
      expect(authGatedRes.status).toBe(401);
      const body = await authGatedRes.json();
      expect(body.error.code).toBe("UNAUTHENTICATED");
    }
  });

  it("rejects POST, PATCH, PUT, and DELETE missing Origin with 403 FORBIDDEN", async () => {
    const app = buildTestApp();

    for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
      const res = await app.request("/api/test-mutate", {
        method,
        headers: {
          "X-SyncSpace-CSRF": "1",
        },
      });
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toEqual({
        error: {
          code: "FORBIDDEN",
          message: "Origin not allowed",
          requestId: expect.any(String),
        },
      });
      expect(res.headers.get("X-Request-Id")).toBe(body.error.requestId);
    }
  });

  it("rejects disallowed, null, malformed, wildcard, path, and query Origin headers on mutations with 403", async () => {
    const app = buildTestApp();

    const badOrigins = [
      "https://evil.example.com",
      "null",
      "://malformed-url",
      "*",
      "https://*.localhost:3000",
      "http://localhost:3000/app",
      "http://localhost:3000?evil=1",
    ];

    for (const badOrigin of badOrigins) {
      const res = await app.request("/api/test-mutate", {
        method: "POST",
        headers: {
          Origin: badOrigin,
          "X-SyncSpace-CSRF": "1",
        },
      });

      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).not.toContain(badOrigin);
      const parsed = JSON.parse(text);
      expect(parsed).toEqual({
        error: {
          code: "FORBIDDEN",
          message: "Origin not allowed",
          requestId: expect.any(String),
        },
      });
      expect(res.headers.get("X-Request-Id")).toBe(parsed.error.requestId);
    }
  });

  it("rejects missing X-SyncSpace-CSRF from allowed Origin with 403 while preserving CORS headers", async () => {
    const app = buildTestApp();

    const res = await app.request("/api/test-mutate", {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
      },
    });

    expect(res.status).toBe(403);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:3000"
    );
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(res.headers.get("Vary")).toContain("Origin");
    const body = await res.json();
    expect(body).toEqual({
      error: {
        code: "FORBIDDEN",
        message: "Missing or invalid CSRF header",
        requestId: expect.any(String),
      },
    });
    expect(res.headers.get("X-Request-Id")).toBe(body.error.requestId);
  });

  it("rejects invalid X-SyncSpace-CSRF header values with 403", async () => {
    const app = buildTestApp();

    for (const badToken of ["0", "true", "2", "", "   "]) {
      const res = await app.request("/api/test-mutate", {
        method: "PATCH",
        headers: {
          Origin: "http://localhost:3000",
          "X-SyncSpace-CSRF": badToken,
        },
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toEqual({
        error: {
          code: "FORBIDDEN",
          message: "Missing or invalid CSRF header",
          requestId: expect.any(String),
        },
      });
      expect(res.headers.get("X-Request-Id")).toBe(body.error.requestId);
    }
  });

  it("rejects Sec-Fetch-Site: cross-site and unknown Sec-Fetch-Site values with 403 without leaking raw values", async () => {
    const app = buildTestApp();

    for (const badSite of ["cross-site", "CROSS-SITE", "invalid", "spoofed-value"]) {
      const res = await app.request("/api/test-mutate", {
        method: "POST",
        headers: {
          Origin: "http://localhost:3000",
          "X-SyncSpace-CSRF": "1",
          "Sec-Fetch-Site": badSite,
        },
      });

      expect(res.status).toBe(403);
      const rawText = await res.text();
      expect(rawText).not.toContain(badSite);
      const parsed = JSON.parse(rawText);
      expect(parsed).toEqual({
        error: {
          code: "FORBIDDEN",
          message: "Cross-site request blocked",
          requestId: expect.any(String),
        },
      });
      expect(res.headers.get("X-Request-Id")).toBe(parsed.error.requestId);
    }
  });

  it("excludes /api/auth/* routes from X-SyncSpace-CSRF middleware enforcement", async () => {
    const app = buildTestApp();

    const res = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: "user@example.com", password: "pw" }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authHandled: true });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:3000"
    );
  });

  it("throws when attempting to disable CSRF protection in production", () => {
    expect(() =>
      createApp({
        db: {} as any,
        auth: { api: { getSession: async () => null }, handler: async () => new Response() } as any,
        csrf: { enabled: false },
        config: {
          NODE_ENV: "production",
          PORT: 4000,
          HOST: "0.0.0.0",
          DB_POOL_MAX: 10,
          DATABASE_URL: "postgres://user:pass@localhost:5432/syncspace",
          BETTER_AUTH_SECRET: "a_very_secure_secret_with_more_than_32_characters_here",
          BETTER_AUTH_URL: "https://api.syncspace.dev",
          ALLOWED_ORIGINS: "https://app.syncspace.dev",
          WS_MAX_CONNECTIONS: 1000,
          EMAIL_FROM: "SyncSpace <noreply@syncspace.dev>",
          RESEND_API_KEY: "re_valid_key",
        },
      })
    ).toThrowError("CSRF protection cannot be disabled in production");
  });

  it("allows mutations without CSRF headers in non-production when csrf.enabled is false", async () => {
    const app = buildTestApp({ csrfEnabled: false, nodeEnv: "test" });

    const res = await app.request("/api/test-mutate", {
      method: "POST",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mutated: true });
  });

  it("respects process.env.ALLOWED_ORIGINS when createApp() is called without options.config", async () => {
    process.env["ALLOWED_ORIGINS"] = "https://custom.syncspace.dev";
    const mockAuth = {
      api: { getSession: async () => null },
      handler: async () => new Response(),
    } as any;

    const app = createApp({
      db: {} as any,
      auth: mockAuth,
    });
    app.post("/api/test-env-origin", (c) => c.json({ ok: true }));

    const allowedRes = await app.request("/api/test-env-origin", {
      method: "POST",
      headers: {
        Origin: "https://custom.syncspace.dev",
        "X-SyncSpace-CSRF": "1",
      },
    });
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://custom.syncspace.dev"
    );

    const disallowedRes = await app.request("/api/test-env-origin", {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
        "X-SyncSpace-CSRF": "1",
      },
    });
    expect(disallowedRes.status).toBe(403);
    expect(disallowedRes.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});
