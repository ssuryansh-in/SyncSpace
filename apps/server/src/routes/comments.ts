import { Hono } from "hono";
import { z } from "zod";
import type { Database } from "../db/index.js";
import type { Auth } from "../auth/index.js";
import { createRequireAuth } from "../middleware/auth.js";
import { createRateLimiter } from "../middleware/rate-limit.js";
import { CommentService } from "../services/comment.js";
import { sendErrorResponse } from "../utils/error-response.js";

const uuidParamSchema = z.string().uuid("Invalid ID format");

export interface CommentRouteOptions {
  db: Database;
  auth: Auth;
  commentRateLimit?: {
    enabled?: boolean | undefined;
    windowMs?: number | undefined;
    max?: number | undefined;
  } | undefined;
}

/**
 * Creates and configures the comment router (/api/comments).
 * Reference: docs/SPECIFICATION.md Section 10.3
 */
export function createCommentRoutes(options: CommentRouteOptions): Hono {
  const router = new Hono();
  const db = options.db;

  // Protect all comment routes with session authentication
  router.use("*", createRequireAuth(options.auth));

  // Per-user sliding-window rate limiter for comment deletions
  const commentRateLimiter = createRateLimiter({
    enabled: options.commentRateLimit?.enabled ?? true,
    windowMs: options.commentRateLimit?.windowMs ?? 60_000,
    max: options.commentRateLimit?.max ?? 30,
    message: "Too many comment requests. Please try again later.",
  });

  // DELETE /api/comments/:commentId - Soft delete comment
  router.delete("/:commentId", commentRateLimiter, async (c) => {
    const user = c.get("user");
    const commentId = c.req.param("commentId");

    if (!commentId || !uuidParamSchema.safeParse(commentId).success) {
      return sendErrorResponse(c, {
        status: 400,
        code: "VALIDATION_ERROR",
        message: "Invalid comment ID",
      });
    }

    const result = await CommentService.deleteComment(db, {
      commentId,
      callerId: user.id,
    });

    return c.json(result);
  });

  return router;
}

