import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";

describe("Strict Allowlist CORS Middleware (M10 Stage 1)", () => {
  const mockAuth = {
    api: {
      getSession: async () => null,
    },
    handler: async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  } as any;

  function buildTestApp(allowedOrigins?: Set<string> | string[] | string) {
    const app = createApp({
      db: {} as any,
      auth: mockAuth,
      allowedOrigins,
      checkDb: async () => ({ ok: true }),
      isShuttingDown: () => false,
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

    app.get("/api/test-ok", (c) => {
      c.header("Vary", "Cookie");
      return c.json({ ok: true });
    });

    app.post("/api/test-post", (c) => c.json({ created: true }, 201));

    app.get("/api/test-boom", () => {
      throw new Error("Simulated route failure");
    });

    app.get("/api/test-immutable", () => {
      return Response.redirect("http://localhost:3000/after", 302);
    });

    return app;
  }

  it("sets exact ACAO, ACAC, Expose-Headers, and appends Vary: Origin on allowed GET and POST requests", async () => {
    const app = buildTestApp("http://localhost:3000");

    const getRes = await app.request("/api/test-ok", {
      method: "GET",
      headers: { Origin: "http://localhost:3000" },
    });

    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:3000"
    );
    expect(getRes.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(getRes.headers.get("Access-Control-Expose-Headers")).toBe(
      "X-Request-Id, Retry-After"
    );
    expect(getRes.headers.get("Vary")).toBe("Cookie, Origin");

    const postRes = await app.request("/api/test-post", {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
        "Content-Type": "application/json",
        "X-SyncSpace-CSRF": "1",
      },
      body: JSON.stringify({}),
    });

    expect(postRes.status).toBe(201);
    expect(postRes.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:3000"
    );
    expect(postRes.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(postRes.headers.get("Access-Control-Expose-Headers")).toBe(
      "X-Request-Id, Retry-After"
    );
    expect(postRes.headers.get("Vary")).toBe("Origin");
  });

  it("handles preflight OPTIONS for /api/projects and /api/auth/sign-in/email from allowed origin with 204", async () => {
    const app = buildTestApp("http://localhost:3000");

    for (const path of ["/api/projects", "/api/auth/sign-in/email"]) {
      const res = await app.request(path, {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:3000",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "Content-Type, X-SyncSpace-CSRF",
        },
      });

      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
        "http://localhost:3000"
      );
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
      expect(res.headers.get("Access-Control-Allow-Methods")).toBe(
        "GET, POST, PATCH, PUT, DELETE, OPTIONS"
      );
      expect(res.headers.get("Access-Control-Allow-Headers")).toBe(
        "Content-Type, Idempotency-Key, X-Request-Id, X-SyncSpace-CSRF"
      );
      expect(res.headers.get("Access-Control-Expose-Headers")).toBe(
        "X-Request-Id, Retry-After"
      );
      expect(res.headers.get("Access-Control-Max-Age")).toBe("600");
      expect(res.headers.get("Vary")).toBe(
        "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
      );
    }
  });

  it("rejects preflight OPTIONS from disallowed, null, wildcard, or missing origins with 403 and omits ACAO/ACAC", async () => {
    const app = buildTestApp("http://localhost:3000");

    const invalidPreflights: Array<Record<string, string>> = [
      {
        Origin: "https://evil.example.com",
        "Access-Control-Request-Method": "POST",
      },
      {
        Origin: "null",
        "Access-Control-Request-Method": "POST",
      },
      {
        Origin: "https://*.localhost:3000",
        "Access-Control-Request-Method": "POST",
      },
      {
        "Access-Control-Request-Method": "POST",
      },
    ];

    for (const headers of invalidPreflights) {
      const res = await app.request("/api/projects", {
        method: "OPTIONS",
        headers,
      });

      expect(res.status).toBe(403);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
      expect(res.headers.get("Vary")).toContain("Origin");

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

  it("omits ACAO and ACAC while setting Vary: Origin on regular requests from disallowed origin", async () => {
    const app = buildTestApp("http://localhost:3000");

    const res = await app.request("/api/test-ok", {
      method: "GET",
      headers: { Origin: "https://evil.example.com" },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(res.headers.get("Access-Control-Expose-Headers")).toBeNull();
    expect(res.headers.get("Vary")).toBe("Cookie, Origin");
  });

  it("allows regular requests without Origin header and sets Vary: Origin without ACAO/ACAC", async () => {
    const app = buildTestApp("http://localhost:3000");

    const res = await app.request("/api/test-ok", {
      method: "GET",
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(res.headers.get("Vary")).toBe("Cookie, Origin");
  });

  it("attaches ACAO and ACAC to 401, 404, and 500 error responses for allowed origins", async () => {
    const app = buildTestApp("http://localhost:3000");

    const res401 = await app.request("/api/workspaces", {
      method: "GET",
      headers: { Origin: "http://localhost:3000" },
    });
    expect(res401.status).toBe(401);
    expect(res401.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:3000"
    );
    expect(res401.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(res401.headers.get("Vary")).toContain("Origin");

    const res404 = await app.request("/api/non-existent-endpoint", {
      method: "GET",
      headers: { Origin: "http://localhost:3000" },
    });
    expect(res404.status).toBe(404);
    expect(res404.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:3000"
    );
    expect(res404.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(res404.headers.get("Vary")).toContain("Origin");

    const res500 = await app.request("/api/test-boom", {
      method: "GET",
      headers: { Origin: "http://localhost:3000" },
    });
    expect(res500.status).toBe(500);
    expect(res500.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:3000"
    );
    expect(res500.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(res500.headers.get("Vary")).toContain("Origin");
  });

  it("handles immutable Response headers safely without throwing", async () => {
    const app = buildTestApp("http://localhost:3000");

    const res = await app.request("/api/test-immutable", {
      method: "GET",
      headers: { Origin: "http://localhost:3000" },
    });

    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("http://localhost:3000/after");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
      "http://localhost:3000"
    );
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(res.headers.get("Vary")).toContain("Origin");
  });

  it("does not emit CORS headers on /health or /ready", async () => {
    const app = buildTestApp("http://localhost:3000");

    for (const path of ["/health", "/ready"]) {
      const res = await app.request(path, {
        method: "GET",
        headers: { Origin: "http://localhost:3000" },
      });

      expect(res.status).toBe(200);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
      expect(res.headers.get("Vary")).toBeNull();
    }
  });

  it("reflects only the single matching normalized origin when multiple origins are configured", async () => {
    const app = buildTestApp(
      "https://app.syncspace.dev, https://admin.syncspace.dev"
    );

    const res1 = await app.request("/api/test-ok", {
      method: "GET",
      headers: { Origin: "https://ADMIN.syncspace.dev" },
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://admin.syncspace.dev"
    );
    expect(res1.headers.get("Access-Control-Allow-Origin")).not.toContain(",");
    expect(res1.headers.get("Access-Control-Allow-Origin")).not.toBe("*");

    const res2 = await app.request("/api/test-ok", {
      method: "GET",
      headers: { Origin: "https://app.syncspace.dev" },
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://app.syncspace.dev"
    );
  });
});
