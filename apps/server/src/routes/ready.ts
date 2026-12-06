import { Hono } from "hono";
import { checkDbHealth } from "../db/index.js";
import { sendErrorResponse } from "../utils/error-response.js";

export interface ReadyRouteOptions {
  checkDb?: (() => Promise<{ ok: boolean; error?: string }>) | undefined;
  isShuttingDown?: (() => boolean) | undefined;
}

/**
 * Creates the /ready route handler.
 * Accepts optional checkDb and isShuttingDown dependencies for testing.
 */
export function createReadyRoute(options: ReadyRouteOptions = {}): Hono {
  const router = new Hono();
  const dbHealthChecker = options.checkDb ?? checkDbHealth;
  const isShuttingDown = options.isShuttingDown ?? (() => false);

  router.get("/", async (c) => {
    if (isShuttingDown()) {
      return sendErrorResponse(c, {
        status: 503,
        code: "SERVICE_UNAVAILABLE",
        message: "Server is shutting down",
      });
    }

    const result = await dbHealthChecker();
    if (!result.ok) {
      return sendErrorResponse(c, {
        status: 503,
        code: "SERVICE_UNAVAILABLE",
        message: "Database unreachable",
      });
    }

    return c.json(
      {
        status: "ready",
        database: "connected",
      },
      200
    );
  });

  return router;
}

export const readyRoute = createReadyRoute();
