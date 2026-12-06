import type { Context, Next } from "hono";
import { sendErrorResponse } from "../utils/error-response.js";

export interface RateLimiterOptions {
  windowMs?: number | undefined;
  max?: number | undefined;
  enabled?: boolean | undefined;
  message?: string | undefined;
}

/**
 * Lightweight in-memory, per-process sliding-window rate limiter for sensitive endpoints.
 * Reference: docs/SPECIFICATION.md Section 6.2 & 12.9
 */
export function createRateLimiter(options: RateLimiterOptions = {}) {
  const windowMs = options.windowMs ?? 60_000;
  const max = options.max ?? 10;
  const enabled = options.enabled ?? true;
  const message = options.message ?? "Too many requests. Please try again later.";
  const hits = new Map<string, number[]>();

  return async function rateLimiter(c: Context, next: Next) {
    if (!enabled) {
      return next();
    }

    const user = c.get("user");
    const ip =
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
      c.req.header("cf-connecting-ip") ||
      "127.0.0.1";
    const key = user?.id ? `user:${user.id}` : `ip:${ip}`;

    const now = Date.now();

    // Periodic / on-request cleanup: prune expired entries to prevent memory retention
    for (const [k, timestamps] of hits.entries()) {
      if (timestamps.length === 0 || now - timestamps[timestamps.length - 1]! >= windowMs) {
        hits.delete(k);
      }
    }

    const timestamps = hits.get(key) || [];
    const recent = timestamps.filter((t) => now - t < windowMs);

    if (recent.length >= max) {
      const oldestTimestamp = recent[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((windowMs - (now - oldestTimestamp)) / 1000)
      );
      if (typeof c.header === "function") {
        c.header("Retry-After", String(retryAfterSeconds));
      }

      return sendErrorResponse(c, {
        status: 429,
        code: "RATE_LIMITED",
        message,
      });
    }

    recent.push(now);
    hits.set(key, recent);
    await next();
  };
}
