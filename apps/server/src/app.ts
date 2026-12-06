import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { healthRoute } from "./routes/health.js";
import { createReadyRoute } from "./routes/ready.js";
import { createWorkspaceRoutes } from "./routes/workspaces.js";
import { createProjectRoutes } from "./routes/projects.js";
import { createTaskRoutes } from "./routes/tasks.js";
import { createCommentRoutes } from "./routes/comments.js";
import { createAuth, type Auth } from "./auth/index.js";
import { db as defaultDb, type Database } from "./db/index.js";
import type { EnvConfig } from "./config/env.js";
import { AppError } from "./errors/index.js";
import { createCorsMiddleware } from "./middleware/cors.js";
import { createCsrfMiddleware } from "./middleware/csrf.js";
import { createRequestIdMiddleware } from "./middleware/request-id.js";
import { createRequestLoggerMiddleware } from "./middleware/request-logger.js";
import { sendErrorResponse } from "./utils/error-response.js";
import {
  createLogger,
  redactSensitive,
  type Logger,
} from "./utils/logger.js";
import { parseAllowedOrigins } from "./utils/origin.js";

export interface AppOptions {
  config?: EnvConfig | undefined;
  allowedOrigins?: Set<string> | string[] | string | undefined;
  checkDb?: (() => Promise<{ ok: boolean; error?: string }>) | undefined;
  isShuttingDown?: (() => boolean) | undefined;
  auth?: Auth | undefined;
  db?: Database | undefined;
  logger?: Logger | undefined;
  csrf?: {
    enabled?: boolean | undefined;
  } | undefined;
  rateLimit?: {
    enabled?: boolean | undefined;
    windowMs?: number | undefined;
    max?: number | undefined;
  } | undefined;
  searchRateLimit?: {
    enabled?: boolean | undefined;
    windowMs?: number | undefined;
    max?: number | undefined;
  } | undefined;
  commentRateLimit?: {
    enabled?: boolean | undefined;
    windowMs?: number | undefined;
    max?: number | undefined;
  } | undefined;
}

/**
 * Creates and configures the Hono application instance.
 * Decoupled from the network listener for fast, in-memory testing.
 */
export function createApp(options: AppOptions = {}): Hono {
  if (
    (options.config?.NODE_ENV ?? process.env["NODE_ENV"]) === "production" &&
    options.csrf?.enabled === false
  ) {
    throw new Error("CSRF protection cannot be disabled in production");
  }

  const app = new Hono();
  const targetDb = options.db ?? defaultDb;
  const authInstance =
    options.auth ?? createAuth({ env: options.config, db: targetDb });
  const allowedOriginsSet = parseAllowedOrigins(
    options.allowedOrigins ??
      options.config?.ALLOWED_ORIGINS ??
      process.env["ALLOWED_ORIGINS"]
  );
  const logger =
    options.logger ??
    createLogger({
      env: options.config?.NODE_ENV ?? process.env["NODE_ENV"],
    });

  // Request ID propagation and structured JSON request logging
  app.use("*", createRequestIdMiddleware());
  app.use("*", createRequestLoggerMiddleware({ logger }));

  // Strict allowlist CORS for all HTTP API endpoints (including /api/auth/*)
  app.use("/api/*", createCorsMiddleware({ allowedOrigins: allowedOriginsSet }));

  // HTTP CSRF & Origin protection for state-changing /api/* routes (excluding /api/auth/*)
  app.use(
    "/api/*",
    createCsrfMiddleware({
      allowedOrigins: allowedOriginsSet,
      enabled: options.csrf?.enabled ?? true,
    })
  );

  // Standardized 404 Not Found handler
  app.notFound((c) => {
    return sendErrorResponse(c, {
      status: 404,
      code: "NOT_FOUND",
      message: "Route not found",
    });
  });

  // Standardized application error handler
  app.onError((err, c) => {
    if (err instanceof AppError) {
      return sendErrorResponse(c, {
        status: err.statusCode as ContentfulStatusCode,
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      });
    }

    logger.error({
      event: "server.unhandled_error",
      message: "Unhandled application error",
      requestId:
        typeof c.get === "function" ? c.get("requestId") ?? null : null,
      method: c.req.method,
      path: c.req.path,
      actorId:
        typeof c.get === "function" ? c.get("user")?.id ?? null : null,
      errorCode: "INTERNAL_ERROR",
      errorName: err.name || "Error",
      errorMessage: redactSensitive(err.message),
    });

    return sendErrorResponse(c, {
      status: 500,
      code: "INTERNAL_ERROR",
      message: "Internal server error",
    });
  });

  // Mount routes
  app.on(["POST", "GET"], "/api/auth/*", (c) => authInstance.handler(c.req.raw));
  app.route(
    "/api/workspaces",
    createWorkspaceRoutes({
      db: targetDb,
      auth: authInstance,
      rateLimit: options.rateLimit,
    })
  );
  app.route(
    "/api/projects",
    createProjectRoutes({
      db: targetDb,
      auth: authInstance,
      searchRateLimit:
        options.searchRateLimit ??
        (options.rateLimit?.enabled === false ? { enabled: false } : undefined),
    })
  );
  const commentRateLimitConfig =
    options.commentRateLimit ??
    (options.rateLimit?.enabled === false ? { enabled: false } : undefined);

  app.route(
    "/api/tasks",
    createTaskRoutes({
      db: targetDb,
      auth: authInstance,
      commentRateLimit: commentRateLimitConfig,
    })
  );
  app.route(
    "/api/comments",
    createCommentRoutes({
      db: targetDb,
      auth: authInstance,
      commentRateLimit: commentRateLimitConfig,
    })
  );
  app.route("/health", healthRoute);
  app.route(
    "/ready",
    createReadyRoute({
      checkDb: options.checkDb,
      isShuttingDown: options.isShuttingDown,
    })
  );

  return app;
}

