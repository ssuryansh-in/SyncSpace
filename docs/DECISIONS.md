# SyncSpace — Architectural Decisions

This document records the confirmed architectural decisions, design rationale, accepted trade-offs, and unresolved engineering choices for SyncSpace, based on [`SPECIFICATION.md`](SPECIFICATION.md).

---

## 1. Confirmed Decisions (Explicitly Established by `docs/SPECIFICATION.md`)

The decisions in this section are mandatory engineering requirements established directly by the specification. They must be preserved across all implementations.

### ADR-01: Modular Monolith with Decoupled Next.js Frontend
- **Specification Reference:** Sections 1, 13.1, 13.2, 21.
- **Confirmed Requirement:** Deploy the backend as a single long-running Node.js process for HTTP and WebSockets, completely decoupled from the Next.js frontend. Next.js serves the UI only; WebSockets and domain logic are **never** hosted in Next.js API routes or serverless functions.
- **Design Rationale:** Next.js serverless and edge runtimes do not support persistent WebSocket connections, background event-loop polling, or dedicated PostgreSQL `LISTEN` connections. Decoupling preserves a clean boundary: Next.js is pure presentation; the persistent Node.js server owns domain logic, APIs, and real-time synchronization.
- **Framework Status:** Provisionally resolved to **Hono** using `@hono/node-server` (see Section 2, Decision 1 for full rationale, trade-offs, and historical evaluation).
- **Rejected Alternatives:**
  - *Unified Next.js Monolith with custom server:* Adds operational fragility, breaks standard Next.js build optimizations, and complicates independent scaling.
  - *Microservices:* Explicit non-goal for v1; distributed transactions across services compromise atomicity.

---

### ADR-02: PostgreSQL as the Single Authoritative Source of Truth
- **Specification Reference:** Sections 1, 3.2, 13.1, 21.
- **Confirmed Requirement:** Rely exclusively on PostgreSQL for domain persistence, event ordering, and signaling. Explicitly exclude Redis, Kafka, RabbitMQ, and external streaming platforms for v1.
- **Design Rationale:** Eliminates the dual-write problem. Coordinating state between PostgreSQL and an external message broker requires distributed consensus or two-phase commits. PostgreSQL provides transactional co-commit, monotonic sequences, and notification primitives in a single engine.
- **Accepted Trade-off:** High write loads on a single project are bound by PostgreSQL row-lock contention on the sequence counter.

---

### ADR-03: Single Unified `project_events` Table (No Outbox Table or Publication Flags)
- **Specification Reference:** Sections 8.1, 8.4, 8.6, 10.4, 21.
- **Confirmed Requirement:** Maintain exactly one append-only `project_events` table that serves three distinct roles: (1) audit log, (2) catch-up feed for reconnecting clients, and (3) real-time notification source. Do not maintain a separate outbox table, per-event publication flags, or claim loops (`SKIP LOCKED`).
- **Design Rationale:** In a multi-instance architecture, a global "published" flag cannot represent per-instance delivery state (Instance A may have delivered an event while Instance B has not). Instead, each instance tracks its own in-memory cursor, and PostgreSQL provides the single ordered log.
- **Implementation Status (Milestone 7.5 Completed):** Unified event append and retrieval verified. Both forward catch-up (`GET /api/projects/:projectId/changes`) and reverse-chronological activity history (`GET /api/projects/:projectId/events`) query the append-only `project_events` table under `REPEATABLE READ, READ ONLY` isolation using the existing composite index on `(project_id, seq)`.

---

### ADR-04: Per-Project Transactional Sequence Allocation via Row Lock
- **Specification Reference:** Sections 7.1, 8.2, 21.
- **Confirmed Requirement:** Allocate event sequences strictly inside the domain mutation transaction by acquiring an exclusive row lock (`SELECT last_seq FROM projects WHERE id = :id FOR UPDATE`) and incrementing `last_seq`. Do not use PostgreSQL `CREATE SEQUENCE`.
- **Design Rationale:** Native PostgreSQL sequences can commit out-of-order under concurrent transactions. If Transaction A gets sequence 5 and Transaction B gets sequence 6, Transaction B might commit before Transaction A. A client consuming sequence 6 would advance its cursor, permanently missing sequence 5. Row-locking the project counter enforces strictly monotonic, contiguous, gap-free committed sequences.
- **Accepted Trade-off:** Serializes write mutations per project. This is an intentional v1 trade-off favoring absolute correctness over concurrent write throughput on a single project.

---

### ADR-05: Task-Level Optimistic Concurrency Control (`409 VERSION_CONFLICT`)
- **Specification Reference:** Sections 7.2, 10.5, 21.
- **Confirmed Requirement:** Track an integer `version` on every task. Clients must submit `expectedVersion` for edits and moves. The server verifies `expectedVersion == version`; if outdated, the mutation is rejected with `409 VERSION_CONFLICT`.
- **Design Rationale:** SyncSpace deliberately favors simple, predictable conflict semantics over complex automatic 3-way merging or Operational Transformation / CRDTs. A move colliding with a title edit is rejected so the user can rebase their change against authoritative current state.
- **Rejected Alternatives:**
  - *Last-Write-Wins (LWW):* Silently overwrites concurrent edits, causing catastrophic data loss in collaborative workspaces.
  - *Field-Level Merging / CRDTs:* Tremendous implementation and debugging complexity for v1; creates confusing semantic anomalies when fields are conceptually interdependent.

---

### ADR-06: Fractional Indexing for Task Ordering with Rebalancing
- **Specification Reference:** Sections 7.3, 21.
- **Confirmed Requirement:** Order tasks within columns using fractional indexing rank keys (lexicographically sortable strings). Rebalance the column when any newly computed rank key exceeds 32 characters.
- **Design Rationale:** Allows arbitrary insertions and reordering without shifting all subsequent rows in the database (avoiding $O(N)$ row updates on every move). Rebalancing runs within the move transaction and emits an atomic `column.rebalanced` event containing the complete rebalanced rank map.
- **Accepted Trade-off:** Rebalancing introduces a larger single transaction when a column exceeds the key length threshold, but keeps rank keys compact and query performance fast.

---

### ADR-07: Soft Deletion Policy
- **Specification Reference:** Sections 3.2, 6.5, 7.4, 21.
- **Confirmed Requirement:** In normal product workflows, tasks and projects are archived via `archived_at TIMESTAMPTZ`, and comments are soft-deleted via `deleted_at TIMESTAMPTZ`. Hard deletion is excluded from v1.
- **Design Rationale:** Preserves audit trail integrity in `project_events`. Hard-deleting rows would leave broken foreign keys or phantom references in historical event streams.
- **Implementation Status (Milestone 5 Completed):** Project archival implemented via `archived_at TIMESTAMPTZ` on `projects`. Endpoints `POST /api/projects/:projectId/archive` and `POST /api/projects/:projectId/restore` perform idempotent updates returning the current state without advancing `updatedAt` on repeat calls. Archived projects are excluded from default workspace listings while remaining accessible for read-only history inspection by members. Mutations against archived projects (e.g. `PATCH /api/projects/:projectId`) are strictly rejected with `409 PROJECT_ARCHIVED`. Hard deletion is prohibited.

---

### ADR-08: Workspace-Scoped Authorization Model
- **Specification Reference:** Sections 4.1, 4.2, 21.
- **Confirmed Requirement:** Workspace membership grants access to all projects inside that workspace. Roles are strictly `Owner`, `Admin`, and `Member`.
- **Design Rationale:** Eliminates nested permissions and ACL fragmentation in v1. Workspace boundaries provide clean multi-tenant isolation.
- **Implementation Status (Milestone 4 Completed):** Workspace lifecycle (`workspaces`) and membership management (`workspace_members`) implemented via `WorkspaceService`, `MembershipService`, and Hono router (`/api/workspaces`). Features atomic creation and initial ownership assignment, active-membership filtering, `404 NOT_FOUND` tenant concealment, owner protection (admins cannot modify or remove owner), enumeration-resistant direct member addition by verified email with rate limiting, and atomic ownership transfer (`POST /api/workspaces/:id/transfer-ownership`) where the new owner receives `owner`, the former owner becomes `admin`, and `workspaces.owner_id` is updated in a single transaction with row locking.
- **Implementation Status (Milestone 5 Completed):** Project and board endpoints (`/api/workspaces/:workspaceId/projects` and `/api/projects/:projectId`) enforce workspace-scoped authorization. Role permissions follow Section 4.2: `Owner` and `Admin` may create, view, rename, archive, and restore projects; regular `Member` may create and view projects but receives `403 FORBIDDEN` for lifecycle mutations (`PATCH`, `/archive`, `/restore`). Non-members consistently receive `404 NOT_FOUND` across all project and board endpoints, concealing resource existence. Access is dynamically revoked immediately upon member removal or role demotion.
- **Explicit Non-Goals:** No private projects within workspaces, no project-specific overrides, and no guest/anonymous accounts in v1.

---

### ADR-09: Task Status Defined by Column ID
- **Specification Reference:** Sections 6.3, 9.5, 21.
- **Confirmed Requirement:** A task's status is represented exclusively by its `column_id`. There is no separate `status` column in the `tasks` table. Fixed columns in v1 are `Backlog`, `Todo`, `In Progress`, and `Done`.
- **Design Rationale:** Having both a `column_id` and a `status` enum introduces the risk of state disagreement and desynchronization bugs.
- **Implementation Status (Milestone 5 Completed):** Projects are seeded with exactly four canonical status columns upon creation (`Backlog` at position 0, `Todo` at position 1, `In Progress` at position 2, `Done` at position 3). Column seeding occurs atomically within the project creation database transaction. Database unique constraints on `(project_id, position)` and `(project_id, name)` ensure deterministic column ordering and prevent duplicates.

---

### ADR-10: At-Least-Once Real-Time Delivery with Monotonic Client Catch-Up
- **Specification Reference:** Sections 6.6, 8.4, 8.5, 21.
- **Confirmed Requirement:** WebSockets deliver real-time notifications with at-least-once semantics. The server never claims exactly-once delivery. Clients deduplicate events by `(project_id, seq)` and fetch missing events via the `GET /api/projects/:projectId/changes?after=<seq>` catch-up endpoint.
- **Design Rationale:** Exactly-once distributed delivery across unreliable browser networks is impossible without distributed two-phase commits. Combining at-least-once delivery with client-side deduplication and sequence catch-up guarantees eventual consistency and fault tolerance.

---

### ADR-11: Dedicated Session-Pinned PostgreSQL Connection for `LISTEN`
- **Specification Reference:** Sections 13.2, 21.
- **Confirmed Requirement:** The application maintains a dedicated, non-pooled connection to PostgreSQL exclusively for `LISTEN project_events` and `LISTEN membership_changes`.
- **Design Rationale:** PostgreSQL `LISTEN` is session-scoped. In transaction-pooled database proxies (such as PgBouncer), connections are released back to the pool after each transaction, silently terminating listener subscriptions. A dedicated direct connection ensures uninterrupted event receipt.

---

### ADR-12: Mandatory Idempotency Keys for Entity Creation
- **Specification Reference:** Sections 7.1, 7.5, 10.3, 21.
- **Confirmed Requirement:** `POST /api/projects/:projectId/tasks` and `POST /api/tasks/:taskId/comments` require an `Idempotency-Key` HTTP header.
- **Design Rationale:** Prevents duplicate tasks or comments created by client retries or network timeouts. Handlers acquire the project row lock, compare the SHA-256 `request_hash`, and catch unique constraint races under `READ COMMITTED` isolation, returning the original response upon duplicate retries.

---

### ADR-13: Authentication via Better Auth with Argon2id
- **Specification Reference:** Sections 6.1, 12, 13.1, 21.
- **Confirmed Requirement:** Use Better Auth for authentication, with Argon2id password hashing and database-backed revocable sessions.
- **Design Rationale:** Eliminates the security risk of custom cryptography and password hashing. Database-backed sessions allow immediate revocation upon member removal or security events.
- **Implementation Status (Phase 3.1 & 3.2 Completed):** Runtime initialized with Drizzle ORM PostgreSQL persistence, native `name -> displayName` field mapping, RFC 4122 v4 UUID identifiers, Argon2id hashing (`$argon2id$v=19$m=65536,p=4,t=3`), mandatory email verification (`requireEmailVerification: true`, `autoSignIn: false`), in-memory rate limiting for single-instance v1 deployment, and minimal Resend email dispatch with safe dev/test simulation. Password recovery (Phase 3.2) implemented natively via Better Auth with 1-hour token expiry (`resetPasswordTokenExpiresIn: 3600`), single-use atomic consumption, automatic session revocation on password reset (`revokeSessionsOnPasswordReset: true`), enumeration resistance, Argon2id password hashing for new credentials, and email delivery error sanitization.

---

### ADR-14: PostgreSQL Full-Text Search
- **Specification Reference:** Sections 6.4, 9.10, 21.
- **Confirmed Requirement:** Implement task search using PostgreSQL's built-in full-text search and a GIN index on `title` and `description` (initially framed around generated `tsvector` columns per Section 9.10; implemented in the schema as an expression-based GIN index without a separate generated `tsv` column).
- **Design Rationale:** Avoids introducing an external search cluster (Elasticsearch/Typesense). Provides fast, indexed, tenant-isolated search within the primary database without table storage overhead or trigger maintenance.
- **Implementation Status (Milestone 9 Completed):** Implemented via `idx_tasks_search` (`to_tsvector('english', "title" || ' ' || "description")`) in `0000_futuristic_brood.sql` and `apps/server/src/db/schema/tasks.ts`, `SearchService` (`apps/server/src/services/search.ts`), and `GET /api/projects/:projectId/search` (`apps/server/src/routes/projects.ts`) using `websearch_to_tsquery('english', q)`, per-user in-memory rate limiting (30 requests / 60,000 ms), and `REPEATABLE READ, READ ONLY` snapshot consistency. Verified with 4 pure helper unit tests and 12 PostgreSQL integration tests (including `EXPLAIN (FORMAT JSON)` plan verification for `idx_tasks_search`).

---

### ADR-15: PostgreSQL Row-Level Security (RLS) Deferred Post-v1
- **Specification Reference:** Sections 12.13, 21.
- **Confirmed Requirement:** Enforce multi-tenant authorization in the application service layer for v1; defer database RLS.
- **Design Rationale:** Service-layer authorization paired with rigorous cross-workspace automated tests provides transparent, testable, and maintainable permission enforcement. RLS will be evaluated as defense-in-depth after core correctness is proven.

---

### ADR-16: AI Task Extraction as Optional Post-Core Feature
- **Specification Reference:** Sections 6.8, 18, 21.
- **Confirmed Requirement:** Treat AI task extraction as a P1 feature, implemented only after P0 core correctness criteria are verified. AI suggestions are never committed directly to the database and must be reviewed and confirmed by a human.
- **Design Rationale:** Prevents AI hallucinations or third-party API dependencies from endangering core consistency, authorization, and project milestones.

---

### ADR-17: Point-in-Time Consistent Board Snapshot via REPEATABLE READ
- **Specification Reference:** Sections 8.5, 10.2, 21.
- **Confirmed Requirement:** `GET /api/projects/:projectId/board` must execute within a single PostgreSQL transaction configured with `isolationLevel: "repeatable read"` and `accessMode: "read only"`. The transaction reads project metadata (including `lastSeq`), workspace membership, project columns (`position ASC`), and active tasks (`archivedAt IS NULL`, `rankKey ASC, id ASC`), returning `{ project, columns, tasks, snapshotSeq: project.lastSeq }`.
- **Design Rationale:** In a collaborative system with concurrent mutations, reading the board's task list and the project's sequence counter in separate queries or under default `READ COMMITTED` isolation allows concurrent committed writes to interleave between queries. This can produce an inconsistent state where the task list contains mutations that occurred after the sequence counter was captured (or vice versa). Under `REPEATABLE READ`, all reads see the exact same point-in-time MVCC database snapshot. The client can initialize its board state from the snapshot and seamlessly catch up missing events starting from `snapshotSeq` without lost updates or duplicate state anomalies.
- **Implementation Status (Milestone 7.4-2 Completed):** Implemented in `ProjectService.getBoard` and exposed at `GET /api/projects/:projectId/board`. Validates workspace membership with 404 concealment, filters active tasks, orders tasks deterministically by `(rankKey ASC, id ASC)`, and returns the exact contract envelope `{ project, columns, tasks, snapshotSeq }`. Verified with 11 comprehensive integration test scenarios covering snapshot isolation against concurrent writes, unauthenticated access, tenant isolation, and membership revocation.

---

### ADR-18: Notifications as Triggers for Authoritative Current-State Reconciliation
- **Specification Reference:** Sections 6.6, 12, 13.1, 13.3, 21.
- **Confirmed Requirement:** Membership change notifications emitted on `membership_changes` act as edge triggers, not state authority. The consumer (`MembershipConsumerService`) authoritatively queries PostgreSQL `workspace_members` point-in-time before dispatching domain events (`revoked`, `role_updated`, `added`).
- **Design Rationale:**
  1. **Stale Removal Protection:** In an asynchronous notification pipeline, a delayed `removed` notification can arrive after a user has already been re-added in PostgreSQL. By verifying current state against `workspace_members`, the consumer detects active membership and suppresses false revocation, preventing accidental lockout of valid members.
  2. **Stale Role Update Handling:** A delayed `role_updated` notification arriving after a member was removed detects absence in PostgreSQL and safely converts the event into a `revoked` dispatch.
  3. **Transient DB Error Safety:** Transient database lookup errors (e.g. connection timeout or pool exhaustion) must **never** be interpreted as absence of membership. The error is logged and dispatch is skipped to prevent transient network glitches from triggering false revocations.
  4. **Query-to-Dispatch Race Defense:** Because a mutation can commit between the database lookup and event dispatch, reconciled events are strictly point-in-time observations, not permanent authorization decisions. As specified in Section 6.6, M8.4's fresh PostgreSQL membership check immediately before delivery serves as the mandatory authorization gate. While no non-atomic check can mathematically eliminate every theoretical race between authorization verification and network packet transmission, this pre-delivery query strongly mitigates the query-to-send race without introducing distributed locks or transactional bottlenecks around WebSockets.
  5. **Per-User FIFO Serialization:** Asynchronous notifications affecting the same user are serialized in strict FIFO order using fine-grained promise chains (`workspaceId:userId`). This guarantees that earlier notifications settle before later ones begin processing, while independent users and workspaces process concurrently in parallel.
- **Implementation Status (Milestone 8.2.2 Completed):** Implemented in `MembershipConsumerService` (`apps/server/src/services/membership-consumer.ts`) and integrated into `startServer` / graceful shutdown in `apps/server/src/server.ts`. Verified with 15 deterministic unit test scenarios (using deferred promise barriers) and 6 real PostgreSQL integration test scenarios.

---

### ADR-19: DeliveryEngine Architecture, Concurrent Fan-Out, and Fail-Closed Pre-Dispatch Authorization
- **Specification Reference:** Sections 6.6, 8.4, 8.5, 12, 13.1, 13.2, 13.3, 21.
- **Confirmed Requirement:** Implement a per-instance in-memory project event delivery engine (`DeliveryEngine`) responsible for real-time dispatch of committed events to locally connected subscriber sockets.
- **Architectural Rules & Invariants:**
  1. **Subscription Registration & Protocol C Handoff:**
     - The first subscriber for a project loads the authoritative `projects.last_seq` from PostgreSQL as initial `localLastDeliveredSeq` and triggers an immediate catch-up drain for any events committed during registration.
     - Subsequent subscribers register into the active project state and receive `currentSeq` captured from `projects.last_seq` in PostgreSQL. Clients use `currentSeq` to fetch missing events via `GET /api/projects/:projectId/changes?after=<snapshotSeq>` while buffering live events.
  2. **Per-Project Single Drain Lock & Coalescing:**
     - Strictly one asynchronous drain loop (`activeDrain`) executes per project at any moment.
     - Concurrent wake-ups (`NOTIFY`), polling triggers, or registration drains coalesce by setting `pendingDrain = true`.
     - When the active drain finishes, if `pendingDrain` is true and the engine is running, another drain iteration executes immediately.
     - Projects with zero active subscribers are automatically cleaned up from memory when no drain is running.
  3. **Pre-Dispatch PostgreSQL Authorization Gate (Fail-Closed):**
     - Before fanning out each individual event (inside `dispatchSingleEvent`), the engine performs a fresh batched query against PostgreSQL `workspace_members` for all distinct subscriber user IDs.
     - If the database query encounters a transient error, event dispatch is halted and the project cursor is frozen (`localLastDeliveredSeq` is not advanced), failing closed.
     - While this point-in-time check strongly mitigates unauthorized delivery, it cannot recall an already-authorized in-flight send or eliminate the theoretical query-to-TCP race.
     - Subscribers whose membership is confirmed absent in PostgreSQL are evicted and closed without receiving event data.
  4. **Concurrent Fan-Out & Option A Bounded Send Timeout:**
     - Fan-out to eligible subscribers executes concurrently using `Promise.allSettled`, isolating synchronous throws and asynchronous rejections so one failing or slow subscriber cannot delay or prevent delivery to healthy subscribers.
     - A per-subscriber shutdown guard checks `isShuttingDown` immediately before each individual subscriber send; any send skipped due to shutdown is neither treated as an error nor evicted as a failure.
     - Subscriber sends are bounded by a configurable timeout (default 5000 ms). If a subscriber rejects or times out, it is evicted and closed idempotently.
     - Late promises are tracked so late resolution or rejection cannot mutate delivery state, advance cursors independently, or leak unhandled promise rejections.
     - The project cursor `localLastDeliveredSeq` is advanced strictly after all send promises settle and the engine verifies it is not shutting down.
  5. **Periodic Single-Flight Polling Fallback:**
     - A background polling loop runs nominally every 1 second (configurable).
     - A single-flight guard (`isPolling`) prevents overlapping polling sweeps.
     - The loop iterates active projects with registered subscribers and triggers drain cycles, which query `project_events` for sequences beyond `localLastDeliveredSeq`. Missed NOTIFY signals are recovered on the next successful polling cycle, which runs nominally every second. Database or polling failures may delay recovery until a subsequent successful cycle.
  6. **Tenant-Scoped Revocation Eviction:**
     - The engine integrates with `MembershipConsumerService`'s `revoked` domain events to immediately evict matching subscriber sockets across active projects in that workspace.
  7. **Graceful Shutdown Lifecycle:**
     - Checks `isShuttingDown` at subscription entry, drain start, per-event batch processing, immediately before each individual subscriber's send, and prior to cursor advancement.
     - When `stop()` is invoked, active drains are awaited up to `shutdownTimeoutMs`. If drains settle before the timeout, the timeout handle is cleared immediately via `try/finally` cleanup, and remaining subscribers are closed cleanly without orphan timers or background operations.
- **Design Rationale & Trade-offs:**
  - Preserves PostgreSQL as the single source of truth without external message brokers (ADR-02).
  - Pre-dispatch query strongly mitigates the query-to-send race window without requiring distributed locks or transactional bottlenecks around WebSockets; however, like any non-atomic check, it cannot recall already-authorized in-flight sends or eliminate the query-to-TCP race.
  - Bounded send timeout protects server event loop and database connections from client backpressure.
  - In-memory cursor `localLastDeliveredSeq` ensures only locally relevant projects are tracked, and inactive projects consume zero server memory.
- **Implementation Status (Milestone 8.3 Completed):** Implemented in `DeliveryEngine` (`apps/server/src/services/delivery.ts`) and integrated into `startServer` / graceful shutdown in `apps/server/src/server.ts`. Verified with 13 unit test scenarios and 7 real PostgreSQL integration test scenarios.

---

## 2. Unresolved Technical Choices & Engineering Recommendations

The choices in this section represent areas where the specification leaves multiple valid options open or does not mandate a single implementation detail. These are labeled as **OPEN QUESTION**, with advisory recommendations provided for team review.

### DECISION 1: Backend Framework Selection (Provisional: Hono)
- **Specification Status:** Fully compliant with `docs/SPECIFICATION.md` Sections 13.1 and 21 (which explicitly permit either Fastify or Hono).
- **Decision:** Proceed provisionally with **Hono** as the backend framework, running in a persistent Node.js process via `@hono/node-server` and utilizing its documented Node.js WebSocket support.
- **Historical Analysis & Options Evaluated:**
  - *Option A: Fastify.* Highly mature Node.js framework with built-in schema compilation, rich plugin ecosystem, official `@fastify/websocket` support, and long production history (previously advisory-recommended during early exploration).
  - *Option B: Hono.* Modern, lightweight framework with standard Web Request/Response APIs and first-class TypeScript ergonomics.
- **Rationale & Architectural Trade-offs:**
  1. **Web Standard APIs:** Hono is built upon Web Standard `Request` and `Response` interfaces, reducing framework-specific lock-in and keeping HTTP handlers aligned with standard Fetch API paradigms.
  2. **Validation Architecture:** Input validation at route boundaries uses the separate `@hono/zod-validator` package rather than framework-internal JSON schema compilation.
  3. **Better Auth Compatibility:** Better Auth provides official integrations for both Fastify and Hono; therefore, Better Auth compatibility was evaluated as neutral and is not the sole reason for choosing Hono.
  4. **Process Model:** The backend will run strictly as a persistent Node.js process using `@hono/node-server` (not edge or serverless runtimes), maintaining compatibility with long-lived background loops and PostgreSQL `LISTEN/NOTIFY`.
  5. **WebSocket Support & Testing Mandate:** Real-time communication will leverage documented Node.js WebSocket support for Hono. WebSocket connection lifecycle hooks, graceful shutdown, authentication handshakes, authorization re-checks, and connection management must be explicitly implemented and comprehensively tested when those subsystems are built.
  6. **Dependency Management:** The project will use currently supported, compatible, patched dependency versions and strictly commit the package-manager lockfile (`pnpm-lock.yaml`) for deterministic builds.
  7. **Security & Testing Discipline:** Selecting Hono does not eliminate or lessen the need for rigorous service-layer authorization checks, security reviews, CSRF defenses, or real PostgreSQL integration testing.

---

### OPEN QUESTION 2: Fractional Indexing Implementation
- **Specification Status:** **UNRESOLVED IN SPECIFICATION.**
  - Section 7.3 requires *"fractional rank keys (lexicographically sortable strings generated by a well-tested fractional-indexing implementation)"*, but leaves the exact library choice open.
- **Option Analysis:**
  - *Option A:* Adopt an established, well-tested npm library (such as `fractional-indexing` by Figma/David Greenspan).
  - *Option B:* Implement a custom lexicographical string generator.
- **Advisory Recommendation (Pending Team Approval):** **Option A (`fractional-indexing`).** Fractional indexing algorithms have subtle edge cases regarding string growth, base-62 encoding, and boundary conditions. Leveraging an established, thoroughly tested algorithm prevents ordering regressions.

---

### OPEN QUESTION 3: Better Auth Drizzle Migration Management Strategy
- **Specification Status:** **UNRESOLVED IN SPECIFICATION.**
  - Section 13.1 states: *"Manage Better Auth auth tables through the same Drizzle migration workflow as the application schema: generate or review its schema definitions, commit migrations, and apply all schema changes through one migration pipeline."*
  - The exact tooling mechanism for reconciling Better Auth's schema with Drizzle migrations is not specified.
- **Option Analysis:**
  - *Option A:* Generate Better Auth schema definitions via Better Auth CLI into Drizzle schema files and manage them in the central migration pipeline.
  - *Option B:* Hand-author Drizzle schema definitions matching Better Auth's expected model.
- **Advisory Recommendation (Pending Team Approval):** **Option A.** Generating schema via CLI and checking the resulting Drizzle migrations into version control ensures 100% compatibility with Better Auth while fulfilling the spec mandate of a single unified migration pipeline.

---

### OPEN QUESTION 4: Target Deployment Host Selection
- **Specification Status:** **UNRESOLVED IN SPECIFICATION.**
  - Section 13.2 states: *"Deploy to a platform that supports long-running processes, such as Railway, Render, or Fly.io, plus managed PostgreSQL."*
- **Option Analysis:** Railway, Render, or Fly.io with managed PostgreSQL.
- **Advisory Recommendation (Pending Team Approval):** **Render or Railway.** Both provide native support for long-running Node.js Docker/process containers, persistent WebSockets, and direct PostgreSQL connections suitable for `LISTEN/NOTIFY`.

---

### OPEN QUESTION 5: Race Condition Between Membership Revocation and In-Flight WebSocket Delivery
- **Specification Status:** **UNRESOLVED ATOMICITY BOUNDARY IN TRANSPORT & ENGINE (M8.3 / M8.4).**
  - Sections 6.6, 12, 13.1, and 21 require immediate revocation of workspace access and socket disconnection upon membership removal or role demotion.
- **Open Security Dilemma:**
  - When a user's workspace membership is revoked or demoted in PostgreSQL, a concurrent in-flight WebSocket delivery loop on another thread or process instance could evaluate membership immediately before deletion commits or immediately before receiving/processing the `membership_changes` notification.
  - Because database queries and TCP/WebSocket sends cannot be made atomic without distributed locks or transactional bottlenecks around network I/O, a race window remains between authorization verification and network transmission.
- **Engineering Status & Known Boundary:**
  - In M8.3 and M8.4, physical WebSocket connections authenticate via Better Auth session cookies at HTTP upgrade (`/api/ws`), verify project/workspace membership at subscription handoff, perform fresh pre-dispatch PostgreSQL checks in `DeliveryEngine` (`dispatchSingleEvent`) immediately prior to fan-out, and hook `MembershipConsumerService` eviction notifications (`ServerUnsubscribedFrame`) and session revalidation (`CloseCode.SESSION_REVOKED`, 4401).
  - Pre-dispatch authorization checks verify membership at database-query time and block dispatch when revocation has already occurred before the check.
  - Authorization and network delivery are not atomic; an in-flight dispatch whose pre-dispatch check completed prior to revocation cannot be recalled once passed to network buffers.
  - Stage 6D (`REVOC-02`) verified point-in-time pre-dispatch authorization and subsequent blocking after direct database deletion, but the asynchronous membership-notification race against an in-flight network send remains unverified.

---

## 11. WebSocket Gateway Admission, Shutdown Safety & Capacity Accounting (M8.4.2 Stage 5)

### Context
The WebSocket Gateway (`WebSocketGateway` at `/api/ws`) terminates HTTP upgrades, validates origins, validates Better Auth sessions, instantiates per-connection lifecycle and protocol components, and manages server shutdown. Three edge conditions were resolved during Stage 5 refinement:
1. A race condition where server shutdown could initiate while asynchronous authentication was awaiting, permitting a late-arriving upgrade to be registered after shutdown snapshotted active connections.
2. Inbound protocol error handling catching `BackpressureError` as a generic internal error and attempting to enqueue another error frame into an overloaded writer.
3. Unbounded active WebSocket connection growth under traffic surges.

### Architectural Decisions
1. **Race-Safe Shutdown Admission:**
   - Shutdown admission closure is strictly monotonic.
   - The gateway rechecks shutdown state immediately after every asynchronous step in `handleUpgrade` (specifically after `auth.api.getSession()` resolves).
   - Sockets are rechecked before calling `wss.handleUpgrade()` and again inside `initializeConnection()` immediately before registry insertion.
   - In-flight upgrade sockets are tracked in `_pendingSockets` and immediately rejected with HTTP 503 Service Unavailable ("Server is shutting down") during `gateway.shutdown()`.
   - No connection can ever be registered into `ConnectionRegistry` after shutdown admission closes.

2. **Inbound Backpressure Escalation:**
   - `handleClientMessage` explicitly detects `BackpressureError`.
   - Upon detecting backpressure, the gateway immediately escalates to `ctx.lifecycle.terminateAbrupt(err)` without attempting to enqueue any further error frames into the congested writer.

3. **Process-Level Connection Capacity Accounting:**
   - Configurable connection upper bound `WS_MAX_CONNECTIONS` (default `1000`, validated as positive safe integer).
   - Checked and reserved atomically in the gateway's synchronous admission path: `registry.size + _pendingReservations < maxConnections`.
   - Accounts for in-flight admissions (`_pendingReservations`) so concurrent upgrade bursts cannot bypass the capacity ceiling.
   - Excess upgrades are rejected fast with HTTP 503 Service Unavailable ("Connection capacity reached") without evicting or disrupting existing connections.
   - Reservations are released on every path (origin failure, auth failure, upgrade error, socket abort, init completion, or shutdown) with idempotent release guards preventing negative accounting.

---

## 12. Realtime Transport Integration & Resilience Validation (M8.4.2 Stages 6A–6D)

### Context
Milestone M8.4.2 validated the end-to-end WebSocket realtime pipeline against a dedicated local PostgreSQL database (`syncspace_test`) across four progressive stages without modifying core architectural boundaries:
- **Stage 6A:** Dedicated test database environment (`syncspace_test`), safety guard (`validateTestDatabaseUrl`), and isolated integration test harness (`apps/server/tests/integration/helpers/realtime-harness.ts`).
- **Stage 6B:** Live pipeline and cross-tenant isolation (`apps/server/tests/integration/realtime-e2e.test.ts`: `E2E-01` through `E2E-04`).
- **Stage 6C:** Protocol C catch-up and live handoff (`apps/server/tests/integration/realtime-catchup.test.ts`: `CATCHUP-01` through `CATCHUP-07`).
- **Stage 6D:** Resilience, revocation, and reconnection (`apps/server/tests/integration/realtime-resilience.test.ts`: `RESIL-01` through `RESIL-07`, `REVOC-01` through `REVOC-04`, `RECON-01` through `RECON-02`).

### Verified Test & Build Results
- **Stage 6B Integration (`realtime-e2e.test.ts`):** 4/4 passed.
- **Stage 6C Integration (`realtime-catchup.test.ts`):** 7/7 passed.
- **Stage 6D Integration (`realtime-resilience.test.ts`):** 13/13 passed (`RESIL-01`–`07`: 7/7, `REVOC-01`–`04`: 4/4, `RECON-01`–`02`: 2/2).
- **Server Unit Test Suite (`test:unit`):** 326/326 passed.
- **Server TypeScript Build (`tsc -p tsconfig.json`):** Passed.
- **Production Source Changes During Stage 6D:** None (test and harness refinements only).

### Runtime Validation Scope & Explicit Qualifications
1. **Live Pipeline, Polling Fallback & Fault Isolation (`E2E-01`–`04`, `RESIL-01`, `RESIL-03`–`07`):**
   - Verified transactional mutation-to-WebSocket propagation, cross-workspace tenant concealment, polling fallback under suppressed listener notifications, slow-consumer `BackpressureError` termination isolating healthy peers, fail-closed cursor freezing on transient database errors, abrupt disconnect cleanup, aborted upgrade reservation release, and heartbeat ping/pong timeouts (`autoPong: false`).
2. **Client Recovery and Catch-Up Validation (`CATCHUP-01`–`07`, `RECON-01`–`02`):**
   - Verified Protocol C client recovery and catch-up flows across reconnects and snapshot-to-subscribe overlaps by combining `GET /api/projects/:projectId/changes` catch-up with live WebSocket frames (`RECON-01`, `RECON-02`), duplicate subscription idempotency (`CATCHUP-06`), and `410 CURSOR_RESET` handling (`CATCHUP-07`).
   - These tests validate client-side recovery and catch-up behavior under the tested failure scenarios and do not claim universal delivery guarantees across arbitrary network partitions.
3. **REVOC-02 Qualification (Pre-Dispatch Authorization vs. Async Notification Race):**
   - REST member removal evicted active subscribers with `ServerUnsubscribedFrame` (`REVOC-01`), revoked resubscription was denied with `FORBIDDEN` (`REVOC-03`), and concurrent revocation preserved cross-workspace isolation (`REVOC-04`).
   - **Qualification (`REVOC-02`):** The test verifies point-in-time pre-dispatch authorization and subsequent delivery blocking after membership deletion. Because deletion in Ordering B executed directly against PostgreSQL after the initial event completed `dispatchSingleEvent`, it did not verify the asynchronous membership-notification race (`MembershipConsumerService` / `membership_changes`) against an in-flight network send. Authorization and network delivery remain non-atomic (see Open Question 5).
4. **RESIL-02 Qualification (Active-Drain Coalescing):**
   - **Qualification (`RESIL-02`):** Active-drain coalescing was verified through `activeDrain`, `pendingDrain`, and contiguous event delivery (`[1, 2, 3]` without duplicates). The exact follow-up `executeDrain` invocation count was not directly instrumented or counted.

---

## 13. Browser-Readiness, Observability, Rate Limiting & Due-Date Filtering (M10 Stages 1–5)

### Context
Milestone 10 prepared the backend HTTP surface for decoupled browser clients (`apps/web` / Next.js) across strict origin enforcement, HTTP CSRF defense, request observability, comment mutation throttling, and task due-date filtering without altering PostgreSQL consistency guarantees or introducing external infrastructure.

### Architectural Decisions & Trade-offs

1. **Shared RFC 6454 Origin Policy, Strict Allowlist CORS & Cookie Hardening:**
   - Unified origin normalization and validation in `apps/server/src/utils/origin.ts`, shared across `loadEnv()` (requiring `https://` origins in `NODE_ENV === "production"`), Better Auth `trustedOrigins`, HTTP CORS (`apps/server/src/middleware/cors.ts`), HTTP CSRF (`apps/server/src/middleware/csrf.ts`), and WebSocket `/api/ws` upgrades (`apps/server/src/realtime/origin.ts` re-exports).
   - Configured Better Auth session cookies explicitly with `HttpOnly`, `SameSite=Lax`, and production `useSecureCookies: true` / `Secure`, and aligned `.env.example` (`BETTER_AUTH_URL=http://localhost:4000`) so `http://localhost:3000` dev web origins remain same-site for `SameSite=Lax` cookies.
   - Strict CORS reflects only exact single allowlisted normalized origins with `Access-Control-Allow-Credentials: true`, `Vary: Origin`, and exposed `X-Request-Id, Retry-After` headers on `/api/*` (leaving `/health` and `/ready` exempt from CORS headers).

2. **HTTP CSRF Architecture (`X-SyncSpace-CSRF: 1` + `Origin` + `Sec-Fetch-Site`):**
   - **Decision:** Protect non-safe `/api/*` app mutations via a 4-layer defense (`HttpOnly`/`SameSite=Lax`/production `Secure` cookies + Fetch Metadata `Sec-Fetch-Site` check + strict RFC 6454 `Origin` allowlist + mandatory custom header `X-SyncSpace-CSRF: 1`), paired with a startup guard rejecting `csrf: { enabled: false }` when `NODE_ENV === "production"`. Routes under `/api/auth/*` remain excluded from custom-header enforcement and rely on Better Auth's built-in origin validation (`disableOriginCheck: false` + normalized `trustedOrigins`).
   - **Rationale over synchronizer / double-submit cookies:** Covers bodyless state-changing routes (such as archive, restore, and delete), forces CORS preflight verification in browsers against the strict origin allowlist, and avoids CSRF token bootstrap endpoints and multi-tab token desynchronization for `apps/web`.

3. **Zero-Dependency Structured JSON Logging & `requestId` Standardization:**
   - **Decision:** Implemented a zero-dependency structured logger (`apps/server/src/utils/logger.ts`), `createRequestIdMiddleware` (`apps/server/src/middleware/request-id.ts`), `createRequestLoggerMiddleware` (`apps/server/src/middleware/request-logger.ts`), and `sendErrorResponse` (`apps/server/src/utils/error-response.ts`) instead of adding external logging packages (e.g., Pino/Winston) for v1.
   - **Guarantees:** Enforces `/^[A-Za-z0-9._-]{1,128}$/` on inbound `X-Request-Id` (rejecting CR/LF before trimming) with UUIDv4 fallback, echoes `X-Request-Id` safely even on immutable `Response` instances, propagates `error.requestId` across all SyncSpace application JSON error envelopes, omits query strings from access logs, recursively redacts sensitive keys/Postgres URLs/`Bearer` tokens (with cycle/depth guards), and replaces raw `console.error` in `app.onError` with sanitized `logger.error` output.

4. **Comment Mutation Rate Limiting & `Retry-After`:**
   - Generalized `createRateLimiter` (`apps/server/src/middleware/rate-limit.ts`) with neutral default messaging and computed positive-integer `Retry-After` headers (preserved on `429` CORS responses), while keeping the explicit member-addition message in `apps/server/src/routes/workspaces.ts`.
   - Added independent per-user sliding-window limiters (`30 req / 60,000 ms`) on `POST /api/tasks/:taskId/comments` and `DELETE /api/comments/:commentId` while leaving `GET /api/tasks/:taskId/comments` unthrottled.
   - **Accepted Trade-off:** Retains the approved in-memory, per-process v1 limiter (non-distributed; no Redis introduced per ADR-02).

5. **Task Due-Date Filtering Without New Index or Migration:**
   - Added `dueBefore`, `dueAfter`, and `hasDueDate` filters on `GET /api/projects/:projectId/tasks` backed by strict Gregorian calendar-date validation (`apps/server/src/utils/date.ts`), and upgraded `dueDate` validation on task create/update so impossible calendar dates (e.g., `2026-02-31`, non-leap `2026-02-29`) reject with `400 VALIDATION_ERROR` before reaching PostgreSQL.
   - `GET /api/projects/:projectId/board` remains strictly unfiltered so board snapshot hydration stays complete and aligned with `snapshotSeq` / Protocol C catch-up.
   - **Accepted Trade-off:** No new `due_date` database index or SQL migration was added for v1 because `idx_tasks_board` already leads with `project_id` and active tasks per v1 board are bounded; a partial `(project_id, due_date)` index can be added cleanly later if query plans justify it at larger scale.
