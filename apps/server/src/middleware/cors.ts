import type { Context, Next } from "hono";
import {
  getSafeRequestId,
  setSafeErrorCode,
} from "../utils/error-response.js";
import { validateOrigin } from "../utils/origin.js";

const CORS_ALLOW_METHODS = "GET, POST, PATCH, PUT, DELETE, OPTIONS";
const CORS_ALLOW_HEADERS =
  "Content-Type, Idempotency-Key, X-Request-Id, X-SyncSpace-CSRF";
const CORS_EXPOSE_HEADERS = "X-Request-Id, Retry-After";
const CORS_MAX_AGE = "600";

export interface CorsMiddlewareOptions {
  allowedOrigins: Set<string>;
}

/**
 * Appends Vary header tokens case-insensitively without overwriting or duplicating existing values.
 */
function appendVaryTokens(headers: Headers, tokens: readonly string[]): void {
  const existing = headers.get("Vary");
  const current = existing
    ? existing
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
    : [];
  const seen = new Set(current.map((v) => v.toLowerCase()));

  for (const token of tokens) {
    const key = token.toLowerCase();
    if (!seen.has(key)) {
      current.push(token);
      seen.add(key);
    }
  }

  if (current.length > 0) {
    headers.set("Vary", current.join(", "));
  }
}

/**
 * Applies header mutations safely even when a downstream handler (e.g. external Response)
 * produced a Response instance with immutable Headers.
 */
function mutateResponseHeaders(
  c: Context,
  mutate: (headers: Headers) => void
): void {
  try {
    mutate(c.res.headers);
  } catch {
    const clonedHeaders = new Headers(c.res.headers);
    mutate(clonedHeaders);
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers: clonedHeaders,
    });
  }
}

/**
 * Strict allowlist CORS middleware for HTTP /api/* routes.
 * - Rejects disallowed/missing/malformed preflight requests with 403 FORBIDDEN.
 * - Attaches exact normalized ACAO + ACAC + Expose-Headers only for allowlisted origins.
 * - Preserves Vary: Origin without wildcard reflection.
 */
export function createCorsMiddleware(options: CorsMiddlewareOptions) {
  const { allowedOrigins } = options;

  return async function corsMiddleware(c: Context, next: Next) {
    const originHeader = c.req.header("Origin");
    const originCheck = validateOrigin(originHeader, allowedOrigins);
    const requestMethodHeader = c.req.header("Access-Control-Request-Method");
    const isPreflight =
      c.req.method === "OPTIONS" &&
      typeof requestMethodHeader === "string" &&
      requestMethodHeader.trim().length > 0;

    if (isPreflight) {
      const headers = new Headers();
      appendVaryTokens(headers, [
        "Origin",
        "Access-Control-Request-Method",
        "Access-Control-Request-Headers",
      ]);

      if (originCheck.valid && originCheck.normalizedOrigin) {
        headers.set(
          "Access-Control-Allow-Origin",
          originCheck.normalizedOrigin
        );
        headers.set("Access-Control-Allow-Credentials", "true");
        headers.set("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
        headers.set("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
        headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
        headers.set("Access-Control-Max-Age", CORS_MAX_AGE);

        return new Response(null, {
          status: 204,
          headers,
        });
      }

      const requestId = getSafeRequestId(c);
      setSafeErrorCode(c, "FORBIDDEN");
      headers.set("Content-Type", "application/json; charset=UTF-8");
      return new Response(
        JSON.stringify({
          error: {
            code: "FORBIDDEN",
            message: "Origin not allowed",
            ...(requestId ? { requestId } : {}),
          },
        }),
        {
          status: 403,
          headers,
        }
      );
    }

    await next();

    mutateResponseHeaders(c, (headers) => {
      appendVaryTokens(headers, ["Origin"]);
      if (originCheck.valid && originCheck.normalizedOrigin) {
        headers.set(
          "Access-Control-Allow-Origin",
          originCheck.normalizedOrigin
        );
        headers.set("Access-Control-Allow-Credentials", "true");
        headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
      }
    });
  };
}
