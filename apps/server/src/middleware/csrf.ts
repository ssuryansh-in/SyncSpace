import type { Context, Next } from "hono";
import { sendErrorResponse } from "../utils/error-response.js";
import { validateOrigin } from "../utils/origin.js";

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ALLOWED_SEC_FETCH_SITES = new Set(["same-origin", "same-site", "none"]);

export interface CsrfMiddlewareOptions {
  allowedOrigins: Set<string>;
  enabled?: boolean | undefined;
}

/**
 * HTTP CSRF & Origin protection middleware for state-changing /api/* endpoints.
 * Excludes safe HTTP methods and Better Auth routes (/api/auth/*), which enforce their own CSRF checks.
 */
export function createCsrfMiddleware(options: CsrfMiddlewareOptions) {
  const { allowedOrigins, enabled = true } = options;

  return async function csrfMiddleware(c: Context, next: Next) {
    if (!enabled) {
      await next();
      return;
    }

    if (SAFE_HTTP_METHODS.has(c.req.method.toUpperCase())) {
      await next();
      return;
    }

    if (c.req.path === "/api/auth" || c.req.path.startsWith("/api/auth/")) {
      await next();
      return;
    }

    // 1. Fetch Metadata protection when browser sends Sec-Fetch-Site
    const secFetchSiteHeader = c.req.header("Sec-Fetch-Site");
    if (secFetchSiteHeader !== undefined) {
      const normalizedSecFetchSite = secFetchSiteHeader.trim().toLowerCase();
      if (
        normalizedSecFetchSite.length > 0 &&
        !ALLOWED_SEC_FETCH_SITES.has(normalizedSecFetchSite)
      ) {
        return sendErrorResponse(c, {
          status: 403,
          code: "FORBIDDEN",
          message: "Cross-site request blocked",
        });
      }
    }

    // 2. Strict RFC 6454 Origin allowlist validation
    const originResult = validateOrigin(c.req.header("Origin"), allowedOrigins);
    if (!originResult.valid) {
      return sendErrorResponse(c, {
        status: 403,
        code: "FORBIDDEN",
        message: "Origin not allowed",
      });
    }

    // 3. Require custom non-simple CSRF header (blocks simple form/cors requests)
    const csrfHeader = c.req.header("X-SyncSpace-CSRF");
    if (csrfHeader?.trim() !== "1") {
      return sendErrorResponse(c, {
        status: 403,
        code: "FORBIDDEN",
        message: "Missing or invalid CSRF header",
      });
    }

    await next();
  };
}
