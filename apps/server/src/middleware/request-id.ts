import { randomUUID } from "node:crypto";
import type { Context, Next } from "hono";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

declare module "hono" {
  interface ContextVariableMap {
    requestId: string;
    errorCode?: string | undefined;
  }
}

function resolveRequestId(rawHeader: string | undefined): string {
  if (typeof rawHeader !== "string" || /[\r\n]/.test(rawHeader)) {
    return randomUUID();
  }

  const trimmed = rawHeader.trim();
  if (!REQUEST_ID_PATTERN.test(trimmed)) {
    return randomUUID();
  }

  return trimmed;
}

function attachResponseRequestId(c: Context, requestId: string): void {
  if (!c.res) {
    return;
  }

  try {
    c.res.headers.set("X-Request-Id", requestId);
  } catch {
    const clonedHeaders = new Headers(c.res.headers);
    clonedHeaders.set("X-Request-Id", requestId);
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers: clonedHeaders,
    });
  }
}

/**
 * Propagates or generates a validated X-Request-Id across the request context
 * and echoes it back on the outgoing HTTP response.
 */
export function createRequestIdMiddleware() {
  return async function requestIdMiddleware(c: Context, next: Next) {
    const requestId = resolveRequestId(c.req.header("X-Request-Id"));
    c.set("requestId", requestId);

    try {
      await next();
    } finally {
      attachResponseRequestId(c, requestId);
    }
  };
}
