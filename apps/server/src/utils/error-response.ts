import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export interface ErrorResponseOptions {
  status: ContentfulStatusCode;
  code: string;
  message: string;
  details?: unknown;
}

/**
 * Safely reads requestId from Hono context, returning undefined if absent
 * or invoked with a partial mock context in unit tests.
 */
export function getSafeRequestId(c: Context): string | undefined {
  const rawRequestId =
    typeof c.get === "function" ? c.get("requestId") : undefined;
  return typeof rawRequestId === "string" && rawRequestId.length > 0
    ? rawRequestId
    : undefined;
}

/**
 * Safely records errorCode on Hono context for downstream structured request logging.
 */
export function setSafeErrorCode(c: Context, code: string): void {
  if (typeof c.set === "function") {
    c.set("errorCode", code);
  }
}

/**
 * Sends a standardized SyncSpace JSON error envelope and records the error code
 * plus requestId (when available in context).
 */
export function sendErrorResponse(
  c: Context,
  options: ErrorResponseOptions
): Response {
  const requestId = getSafeRequestId(c);
  setSafeErrorCode(c, options.code);

  return c.json(
    {
      error: {
        code: options.code,
        message: options.message,
        ...(options.details !== undefined ? { details: options.details } : {}),
        ...(requestId ? { requestId } : {}),
      },
    },
    options.status
  );
}
