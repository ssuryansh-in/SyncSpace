import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/index.js";
import { projects, tasks, workspaceMembers, type Task } from "../db/schema/index.js";
import { AppError } from "../errors/index.js";

export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 50;
export const SEARCH_MAX_QUERY_LENGTH = 200;

export interface SearchProjectTasksParams {
  projectId: string;
  callerId: string;
  query: string;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface SearchProjectTasksResult {
  tasks: Task[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * Normalizes a raw user search query by trimming surrounding whitespace.
 * Pure helper; query tokenization and stop-word handling are delegated to PostgreSQL websearch_to_tsquery.
 */
export function normalizeSearchQuery(rawQuery: string): string {
  return rawQuery.trim();
}

/**
 * Resolves and clamps pagination parameters for task search within approved bounds.
 */
export function resolveSearchPagination(params?: {
  limit?: number | undefined;
  offset?: number | undefined;
}): { limit: number; offset: number } {
  const rawLimit = params?.limit;
  const rawOffset = params?.offset;

  const limit =
    rawLimit !== undefined && Number.isSafeInteger(rawLimit) && rawLimit >= 1
      ? Math.min(rawLimit, SEARCH_MAX_LIMIT)
      : SEARCH_DEFAULT_LIMIT;

  const offset =
    rawOffset !== undefined && Number.isSafeInteger(rawOffset) && rawOffset >= 0
      ? rawOffset
      : 0;

  return { limit, offset };
}

/**
 * Domain service for project-scoped PostgreSQL full-text task search.
 * Reference: docs/SPECIFICATION.md Sections 6.4, 7.4, 9.10, 10.4; docs/DECISIONS.md ADR-14.
 */
export class SearchService {
  /**
   * Searches active (non-archived) tasks within a project across title and description.
   *
   * Security & Consistency:
   * - Executes inside a REPEATABLE READ, READ ONLY transaction so exact total count and
   *   paginated results share the same PostgreSQL MVCC snapshot.
   * - Verifies project existence and caller workspace membership before checking query content,
   *   concealing unauthorized or non-existent projects with 404 NOT_FOUND.
   * - Preserves the exact idx_tasks_search GIN expression:
   *   to_tsvector('english', title || ' ' || description).
   */
  static async searchProjectTasks(
    db: Database,
    params: SearchProjectTasksParams
  ): Promise<SearchProjectTasksResult> {
    const { projectId, callerId } = params;
    const normalizedQuery = normalizeSearchQuery(params.query);
    const { limit, offset } = resolveSearchPagination({
      limit: params.limit,
      offset: params.offset,
    });

    return await db.transaction(
      async (tx) => {
        // 1. Verify project exists
        const [project] = await tx
          .select({
            id: projects.id,
            workspaceId: projects.workspaceId,
          })
          .from(projects)
          .where(eq(projects.id, projectId));

        if (!project) {
          throw AppError.notFound("Project not found");
        }

        // 2. Verify caller is an active member of parent workspace (404 concealment)
        const [membership] = await tx
          .select({ role: workspaceMembers.role })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, project.workspaceId),
              eq(workspaceMembers.userId, callerId)
            )
          );

        if (!membership) {
          throw AppError.notFound("Project not found");
        }

        // 3. Whitespace-only query returns empty results cleanly after authorization
        if (normalizedQuery.length === 0) {
          return {
            tasks: [],
            total: 0,
            limit,
            offset,
          };
        }

        // 4. Exact idx_tasks_search expression predicate (do not wrap in COALESCE or setweight)
        const documentVector = sql`to_tsvector('english', ${tasks.title} || ' ' || ${tasks.description})`;
        const tsQuery = sql`websearch_to_tsquery('english', ${normalizedQuery})`;

        const matchCondition = and(
          eq(tasks.projectId, projectId),
          isNull(tasks.archivedAt),
          sql`${documentVector} @@ ${tsQuery}`
        );

        // 5. Exact total count prior to pagination within the same MVCC snapshot
        const [countRow] = await tx
          .select({
            total: sql<number>`count(*)::int`,
          })
          .from(tasks)
          .where(matchCondition);

        const total = countRow?.total ?? 0;

        if (total === 0 || offset >= total) {
          return {
            tasks: [],
            total,
            limit,
            offset,
          };
        }

        // 6. Paginated results ranked by relevance, then updatedAt DESC, then id ASC
        const matchedTasks = await tx
          .select()
          .from(tasks)
          .where(matchCondition)
          .orderBy(
            desc(sql`ts_rank(${documentVector}, ${tsQuery})`),
            desc(tasks.updatedAt),
            asc(tasks.id)
          )
          .limit(limit)
          .offset(offset);

        return {
          tasks: matchedTasks,
          total,
          limit,
          offset,
        };
      },
      {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }
    );
  }
}
