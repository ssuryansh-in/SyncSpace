import { performance } from "node:perf_hooks";
import type { Context, Next } from "hono";
import type { Logger } from "../utils/logger.js";

export interface RequestLoggerMiddlewareOptions {
  logger: Logger;
}

const PROJECT_ID_PATH_REGEX = /^\/api\/projects\/([0-9a-f-]{36})(?:\/|$)/i;

function extractProjectId(c: Context): string | null {
  const paramValue =
    typeof c.req.param === "function" ? c.req.param("projectId") : undefined;
  if (typeof paramValue === "string" && paramValue.length > 0) {
    return paramValue;
  }

  const match = PROJECT_ID_PATH_REGEX.exec(c.req.path);
  return match?.[1] ?? null;
}

/**
 * Emits a structured JSON access log for each completed HTTP request without
 * logging query strings, credentials, or sensitive headers/payloads.
 */
export function createRequestLoggerMiddleware(
  options: RequestLoggerMiddlewareOptions
) {
  const { logger } = options;

  return async function requestLoggerMiddleware(c: Context, next: Next) {
    const start = performance.now();

    try {
      await next();
    } finally {
      const durationMs = Math.max(0, Math.round(performance.now() - start));
      const method = c.req.method;
      const path = c.req.path;
      const status = c.res?.status ?? 500;
      const requestId =
        typeof c.get === "function" ? c.get("requestId") ?? null : null;
      const actorId =
        typeof c.get === "function" ? c.get("user")?.id ?? null : null;
      const errorCode =
        typeof c.get === "function" ? c.get("errorCode") ?? null : null;
      const projectId = extractProjectId(c);
      const outcome = status >= 400 ? "error" : "success";

      const fields = {
        event: "http.request",
        message: "HTTP request completed",
        requestId,
        operation: `${method} ${path}`,
        method,
        path,
        status,
        durationMs,
        actorId,
        projectId,
        outcome,
        errorCode,
      };

      if (status >= 500) {
        logger.error(fields);
      } else if (status >= 400) {
        logger.warn(fields);
      } else {
        logger.info(fields);
      }
    }
  };
}
