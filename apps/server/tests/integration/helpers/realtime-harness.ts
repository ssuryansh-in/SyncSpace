import WebSocket, { type RawData } from "ws";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { users } from "../../../src/db/schema/index.js";
import { startServer, type ServerHandle } from "../../../src/server.js";
import { createApp } from "../../../src/app.js";
import { createAuth, type Auth } from "../../../src/auth/index.js";
import { loadEnv, type EnvConfig } from "../../../src/config/env.js";
import { PostgresListenerService } from "../../../src/services/listener.js";
import { MembershipConsumerService } from "../../../src/services/membership-consumer.js";
import { DeliveryEngine, type DeliveryEngineOptions } from "../../../src/services/delivery.js";
import { WebSocketGateway } from "../../../src/realtime/index.js";
import type {
  ClientFrame,
  ServerFrame,
  ServerSubscribedFrame,
  ServerErrorFrame,
  WireProjectEvent,
  GatewayLimits,
} from "../../../src/realtime/types.js";
import { testDb, validateTestDatabaseUrl } from "../setup.js";

// ============================================================================
// Types and Options
// ============================================================================

export interface WaitForFrameOptions {
  timeoutMs?: number;
  description?: string;
  fromIndex?: number;
}

export interface WaitForEventOptions {
  seq?: number;
  timeoutMs?: number;
  predicate?: (event: WireProjectEvent) => boolean;
  fromIndex?: number;
}

export interface RealtimeServerContext {
  server: ServerHandle;
  httpBaseUrl: string;
  wsBaseUrl: string;
  app: Hono;
  auth: Auth;
  deliveryEngine: DeliveryEngine;
  gateway: WebSocketGateway;
  listener: PostgresListenerService;
  membershipConsumer: MembershipConsumerService;
  stop: () => Promise<void>;
}

export interface CreateRealtimeServerOptions {
  testUrl?: string;
  allowedOrigins?: string;
  gatewayLimits?: GatewayLimits;
  maxConnections?: number;
  deliveryEngineOptions?: Partial<DeliveryEngineOptions>;
}

/**
 * Creates a deterministic promise barrier for integration test synchronization.
 */
export function createBarrier<T = void>(timeoutMs = 10000): {
  promise: Promise<T>;
  resolve: (val: T) => void;
  reject: (err: Error) => void;
} {
  let resolve!: (val: T) => void;
  let reject!: (err: Error) => void;
  let timer: NodeJS.Timeout | null = null;
  const promise = new Promise<T>((res, rej) => {
    resolve = (val: T) => {
      if (timer) clearTimeout(timer);
      res(val);
    };
    reject = (err: Error) => {
      if (timer) clearTimeout(timer);
      rej(err);
    };
  });
  timer = setTimeout(() => {
    reject(new Error(`Barrier timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  // Prevent unhandled rejection in background if barrier is unawaited
  promise.catch(() => {});
  return {
    promise,
    resolve,
    reject,
  };
}

/**
 * Polls a condition at fixed intervals until it resolves true or times out.
 */
export async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 50,
  description = "condition"
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

// ============================================================================
// TestWebSocketClient
// ============================================================================

/**
 * High-level test client wrapping a native ws.WebSocket connection over loopback TCP.
 * Captures all incoming frames, tracks state, and provides deterministic bounded waiters.
 */
export class TestWebSocketClient {
  public readonly ws: WebSocket;
  public readonly messages: ServerFrame[] = [];
  public readonly rawMessages: string[] = [];
  private _cursor = 0;
  private readonly waiters: Array<{
    predicate: (frame: ServerFrame) => boolean;
    resolve: (frame: ServerFrame) => void;
    reject: (err: Error) => void;
    description: string;
    timer: NodeJS.Timeout;
    targetIndex: number;
  }> = [];
  private _isClosed = false;

  constructor(ws: WebSocket) {
    this.ws = ws;

    this.ws.on("message", (raw: RawData) => {
      const text = typeof raw === "string" ? raw : (raw as Buffer).toString("utf8");
      this.rawMessages.push(text);
      try {
        const frame = JSON.parse(text) as ServerFrame;
        const frameIndex = this.messages.length;
        this.messages.push(frame);

        for (let i = this.waiters.length - 1; i >= 0; i--) {
          const waiter = this.waiters[i]!;
          if (frameIndex >= waiter.targetIndex && waiter.predicate(frame)) {
            clearTimeout(waiter.timer);
            this.waiters.splice(i, 1);
            this._cursor = Math.max(this._cursor, frameIndex + 1);
            waiter.resolve(frame);
          }
        }
      } catch {
        // Non-JSON frame safely stored in rawMessages
      }
    });

    this.ws.on("close", (code, reason) => {
      this._isClosed = true;
      const err = new Error(
        `WebSocket closed before condition met (code: ${code}, reason: ${reason.toString()})`
      );
      for (const waiter of this.waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      this.waiters.length = 0;
    });

    this.ws.on("error", () => {
      // Diagnostic errors tracked via socket events; unhandled rejection prevented
    });
  }

  get rawSocket(): WebSocket {
    return this.ws;
  }

  get receivedMessages(): ServerFrame[] {
    return this.messages;
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  get isClosed(): boolean {
    return this._isClosed || this.ws.readyState === WebSocket.CLOSED;
  }

  get cursor(): number {
    return this._cursor;
  }

  public resetCursor(index = 0): void {
    this._cursor = index;
  }

  /**
   * Transmits raw string data over the wire (useful for malformed JSON testing).
   */
  public async sendRaw(text: string): Promise<void> {
    if (!this.isOpen) {
      throw new Error("Cannot send raw: WebSocket is not open");
    }
    return new Promise<void>((resolve, reject) => {
      this.ws.send(text, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /**
   * Enqueues and transmits a JSON client protocol frame over the wire.
   */
  public async sendAction(frame: ClientFrame | unknown): Promise<void> {
    if (!this.isOpen) {
      throw new Error("Cannot send frame: WebSocket is not open");
    }
    return new Promise<void>((resolve, reject) => {
      this.ws.send(JSON.stringify(frame), (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  /**
   * Waits for an incoming ServerFrame matching the predicate.
   * If a matching frame was already received after the current cursor, resolves immediately.
   * Advances cursor past the matched frame to prevent stale frame re-matching in sequential operations.
   */
  public async waitForFrame<T extends ServerFrame = ServerFrame>(
    predicate: (frame: ServerFrame) => boolean,
    timeoutMsOrOptions?: number | WaitForFrameOptions,
    descriptionArg = "frame"
  ): Promise<T> {
    let timeoutMs = 5000;
    let description = descriptionArg;
    let explicitFromIndex: number | undefined;

    if (typeof timeoutMsOrOptions === "number") {
      timeoutMs = timeoutMsOrOptions;
    } else if (typeof timeoutMsOrOptions === "object" && timeoutMsOrOptions !== null) {
      if (timeoutMsOrOptions.timeoutMs !== undefined) timeoutMs = timeoutMsOrOptions.timeoutMs;
      if (timeoutMsOrOptions.description !== undefined) description = timeoutMsOrOptions.description;
      if (timeoutMsOrOptions.fromIndex !== undefined) explicitFromIndex = timeoutMsOrOptions.fromIndex;
    }

    const searchFrom = explicitFromIndex ?? this._cursor;

    for (let i = searchFrom; i < this.messages.length; i++) {
      const msg = this.messages[i]!;
      if (predicate(msg)) {
        if (explicitFromIndex === undefined) {
          this._cursor = Math.max(this._cursor, i + 1);
        }
        return msg as T;
      }
    }

    if (this.isClosed) {
      throw new Error(`WebSocket already closed while waiting for ${description}`);
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx !== -1) {
          this.waiters.splice(idx, 1);
        }
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for ${description}. Messages received since index ${searchFrom}: ${JSON.stringify(
              this.messages.slice(searchFrom)
            )}`
          )
        );
      }, timeoutMs);

      this.waiters.push({
        predicate,
        resolve: (frame: ServerFrame) => {
          resolve(frame as T);
        },
        reject,
        description,
        timer,
        targetIndex: searchFrom,
      });
    });
  }

  /**
   * Waits for a ServerSubscribedFrame acknowledging subscription to the given projectId.
   */
  public async waitForSubscribed(
    projectId: string,
    timeoutMs = 5000
  ): Promise<ServerSubscribedFrame> {
    return this.waitForFrame<ServerSubscribedFrame>(
      (m) => m?.type === "subscribed" && (m as ServerSubscribedFrame).projectId === projectId,
      { timeoutMs, description: `subscribed to ${projectId}` }
    );
  }

  /**
   * Waits for a ServerEventFrame matching the specified eventType and optional sequence/predicate.
   */
  public async waitForEvent(
    eventType: string,
    options: WaitForEventOptions = {}
  ): Promise<{ type: "event"; event: WireProjectEvent }> {
    const { seq, timeoutMs = 5000, predicate, fromIndex } = options;
    return this.waitForFrame<{ type: "event"; event: WireProjectEvent }>(
      (m) => {
        if (m?.type !== "event") return false;
        const ev = (m as { type: "event"; event: WireProjectEvent }).event;
        if (ev?.eventType !== eventType) return false;
        if (seq !== undefined && ev?.seq !== seq) return false;
        if (predicate && !predicate(ev)) return false;
        return true;
      },
      {
        timeoutMs,
        description: `event ${eventType}${seq !== undefined ? ` (seq ${seq})` : ""}`,
        fromIndex,
      }
    );
  }

  /**
   * Waits for a ServerErrorFrame with optional code matching.
   */
  public async waitForError(
    code?: string,
    timeoutMs = 5000
  ): Promise<ServerErrorFrame> {
    return this.waitForFrame<ServerErrorFrame>(
      (m) => m?.type === "error" && (!code || (m as ServerErrorFrame).code === code),
      { timeoutMs, description: `error ${code ?? ""}` }
    );
  }

  /**
   * Convenience helper to send a subscribe action and await its acknowledgement.
   */
  public async subscribe(
    projectId: string,
    fromSeq?: number,
    timeoutMs = 5000
  ): Promise<ServerSubscribedFrame> {
    await this.sendAction({
      action: "subscribe",
      projectId,
      ...(fromSeq !== undefined ? { fromSeq } : {}),
    });
    return this.waitForSubscribed(projectId, timeoutMs);
  }

  /**
   * Cleanly closes the WebSocket connection with a bounded grace period.
   */
  public async close(code = 1000, reason = "Test client close"): Promise<void> {
    if (this.isClosed) return;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          this.ws.terminate();
        } catch {
          // Socket disposal errors safely ignored
        }
        resolve();
      }, 2000);

      this.ws.once("close", () => {
        clearTimeout(timer);
        resolve();
      });

      try {
        this.ws.close(code, reason);
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

// ============================================================================
// Connection & Server Factory
// ============================================================================

export interface ConnectWebSocketOptions {
  origin?: string;
  timeoutMs?: number;
  autoPong?: boolean;
}

/**
 * Connects a WebSocket client to the server over loopback TCP with authentication cookies.
 */
export async function connectWebSocket(
  wsUrl: string,
  cookie: string,
  originOrOptions: string | ConnectWebSocketOptions = "http://127.0.0.1:4000",
  timeoutMsArg = 5000
): Promise<TestWebSocketClient> {
  const isObj = typeof originOrOptions === "object" && originOrOptions !== null;
  const origin = isObj ? (originOrOptions.origin ?? "http://127.0.0.1:4000") : originOrOptions;
  const timeoutMs = isObj ? (originOrOptions.timeoutMs ?? 5000) : timeoutMsArg;
  const autoPong = isObj ? originOrOptions.autoPong : undefined;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, {
      headers: {
        Cookie: cookie,
        Origin: origin,
      },
      ...(autoPong !== undefined ? { autoPong } : {}),
    });

    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // Socket disposal errors safely ignored
      }
      reject(new Error(`WebSocket connection to ${wsUrl} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    ws.once("open", () => {
      clearTimeout(timer);
      resolve(new TestWebSocketClient(ws));
    });

    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Starts a real SyncSpace HTTP & WebSocket server instance listening on loopback TCP (ephemeral port)
 * against an isolated PostgreSQL test database with full real-time pipeline wiring.
 */
export async function createRealtimeServer(
  options: CreateRealtimeServerOptions = {}
): Promise<RealtimeServerContext> {
  const testUrl = options.testUrl ?? validateTestDatabaseUrl();
  const allowedOrigins =
    options.allowedOrigins ?? "http://localhost:3000,http://127.0.0.1:4000,http://127.0.0.1";

  const dedicatedListenerClient = postgres(testUrl, { max: 1 });
  const listener = new PostgresListenerService({
    sqlClient: dedicatedListenerClient,
    logger: silentLogger,
  });

  const membershipConsumer = new MembershipConsumerService({
    db: testDb,
    listener,
    logger: silentLogger,
  });

  const deliveryEngine = new DeliveryEngine({
    db: options.deliveryEngineOptions?.db ?? testDb,
    listener,
    membershipConsumer,
    shutdownTimeoutMs: 5000,
    logger: silentLogger,
    ...(options.deliveryEngineOptions ?? {}),
  });

  const testEnv = loadEnv({
    NODE_ENV: "test",
    PORT: "0",
    HOST: "127.0.0.1",
    DATABASE_URL: testUrl,
    BETTER_AUTH_SECRET: "integration_test_secret_32_characters_minimum!",
    BETTER_AUTH_URL: "http://127.0.0.1:4000",
    ALLOWED_ORIGINS: allowedOrigins,
  });

  const auth = createAuth({
    db: testDb,
    env: testEnv,
    rateLimit: { enabled: false },
  });

  const app = createApp({
    config: testEnv,
    auth,
    db: testDb,
    rateLimit: { enabled: false },
  });

  const gateway = new WebSocketGateway({
    auth,
    deliveryEngine,
    allowedOrigins,
    db: testDb,
    ...(options.maxConnections !== undefined ? { maxConnections: options.maxConnections } : {}),
    limits: {
      shutdownTimeoutMs: 5000,
      ...(options.gatewayLimits ?? {}),
    },
  });

  let serverHandle: ServerHandle;
  try {
    serverHandle = await startServer({
      config: testEnv,
      app,
      listener,
      membershipConsumer,
      deliveryEngine,
      gateway,
      shutdownTimeoutMs: 5000,
    });
  } catch (err) {
    // Prevent dedicated listener connection leak if startup fails; preserve original error
    await dedicatedListenerClient.end({ timeout: 2 }).catch(() => {});
    throw err;
  }

  const httpBaseUrl = `http://127.0.0.1:${serverHandle.port}`;
  const wsBaseUrl = `ws://127.0.0.1:${serverHandle.port}${gateway.path}`;

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await serverHandle.stop().catch(() => {});
    await dedicatedListenerClient.end({ timeout: 2 }).catch(() => {});
  };

  return {
    server: serverHandle,
    httpBaseUrl,
    wsBaseUrl,
    app,
    auth,
    deliveryEngine,
    gateway,
    listener,
    membershipConsumer,
    stop,
  };
}

// ============================================================================
// Cookie Extraction Helper
// ============================================================================

function extractCookieHeader(res: Response): string {
  let cookies: string[] = [];
  if (typeof (res.headers as any).getSetCookie === "function") {
    cookies = (res.headers as any).getSetCookie();
  } else {
    const raw = res.headers.get("set-cookie");
    if (raw) cookies = [raw];
  }
  return cookies
    .map((c) => c.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

// ============================================================================
// Domain Seeding & HTTP Mutation Helpers
// ============================================================================

/**
 * Creates and verifies a user via Better Auth and logs in, returning user entity and cookie.
 */
export async function seedUserAndLogin(
  httpBaseUrl: string,
  name: string,
  email: string,
  password = "Password123!"
): Promise<{ user: any; cookie: string }> {
  const signUpRes = await fetch(`${httpBaseUrl}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://127.0.0.1:4000",
    },
    body: JSON.stringify({ name, email, password }),
  });

  if (!signUpRes.ok) {
    const errBody = await signUpRes.text();
    throw new Error(`Sign-up failed with status ${signUpRes.status}: ${errBody}`);
  }

  // Set emailVerified directly in database to allow immediate sign-in
  const [dbUser] = await testDb
    .select()
    .from(users)
    .where(eq(users.email, email));

  if (!dbUser) {
    throw new Error(`User not found in DB after signup: ${email}`);
  }

  await testDb
    .update(users)
    .set({ emailVerified: true })
    .where(eq(users.id, dbUser.id));

  const loginRes = await fetch(`${httpBaseUrl}/api/auth/sign-in/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://127.0.0.1:4000",
    },
    body: JSON.stringify({ email, password }),
  });

  if (!loginRes.ok) {
    const errBody = await loginRes.text();
    throw new Error(`Sign-in failed with status ${loginRes.status}: ${errBody}`);
  }

  const cookie = extractCookieHeader(loginRes);
  if (!cookie) {
    throw new Error("No session cookie returned from sign-in");
  }

  return { user: dbUser, cookie };
}

/**
 * Creates a workspace and project with default columns using session cookie.
 */
export async function seedWorkspaceAndProject(
  httpBaseUrl: string,
  cookie: string,
  wsName = "Test Workspace",
  projName = "Test Project"
): Promise<{
  workspace: { id: string; name: string; ownerId: string };
  project: { id: string; name: string; workspaceId: string };
  columns: Array<{ id: string; name: string; projectId: string }>;
}> {
  const wsRes = await fetch(`${httpBaseUrl}/api/workspaces`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "http://localhost:3000",
      "X-SyncSpace-CSRF": "1",
    },
    body: JSON.stringify({ name: wsName }),
  });

  if (!wsRes.ok) {
    const err = await wsRes.text();
    throw new Error(`Workspace creation failed: ${wsRes.status} ${err}`);
  }
  const { workspace } = (await wsRes.json()) as any;

  const projRes = await fetch(`${httpBaseUrl}/api/workspaces/${workspace.id}/projects`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "http://localhost:3000",
      "X-SyncSpace-CSRF": "1",
    },
    body: JSON.stringify({ name: projName }),
  });

  if (!projRes.ok) {
    const err = await projRes.text();
    throw new Error(`Project creation failed: ${projRes.status} ${err}`);
  }
  const { project, columns } = (await projRes.json()) as any;

  return { workspace, project, columns };
}

/**
 * Creates a task via POST /api/projects/:projectId/tasks over loopback HTTP.
 */
export async function createTaskHttp(
  httpBaseUrl: string,
  cookie: string,
  projectId: string,
  payload: {
    title: string;
    columnId: string;
    description?: string;
    assigneeId?: string | null;
    dueDate?: string | null;
  },
  idempotencyKey = crypto.randomUUID()
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${httpBaseUrl}/api/projects/${projectId}/tasks`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "http://localhost:3000",
      "X-SyncSpace-CSRF": "1",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/**
 * Updates a task via PATCH /api/tasks/:taskId over loopback HTTP.
 */
export async function updateTaskHttp(
  httpBaseUrl: string,
  cookie: string,
  taskId: string,
  payload: {
    title?: string;
    description?: string;
    assigneeId?: string | null;
    dueDate?: string | null;
    expectedVersion: number;
  }
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${httpBaseUrl}/api/tasks/${taskId}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "http://localhost:3000",
      "X-SyncSpace-CSRF": "1",
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/**
 * Moves a task to a column via POST /api/tasks/:taskId/move over loopback HTTP.
 */
export async function moveTaskHttp(
  httpBaseUrl: string,
  cookie: string,
  taskId: string,
  payload: {
    columnId: string;
    expectedVersion: number;
    prevTaskId?: string | null;
    nextTaskId?: string | null;
  }
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${httpBaseUrl}/api/tasks/${taskId}/move`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "http://localhost:3000",
      "X-SyncSpace-CSRF": "1",
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/**
 * Archives a task via POST /api/tasks/:taskId/archive over loopback HTTP.
 */
export async function archiveTaskHttp(
  httpBaseUrl: string,
  cookie: string,
  taskId: string
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${httpBaseUrl}/api/tasks/${taskId}/archive`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "http://localhost:3000",
      "X-SyncSpace-CSRF": "1",
    },
    body: JSON.stringify({}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/**
 * Creates a comment on a task via POST /api/tasks/:taskId/comments over loopback HTTP.
 */
export async function createCommentHttp(
  httpBaseUrl: string,
  cookie: string,
  taskId: string,
  body: string,
  idempotencyKey = crypto.randomUUID()
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${httpBaseUrl}/api/tasks/${taskId}/comments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "http://localhost:3000",
      "X-SyncSpace-CSRF": "1",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({ body }),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/**
 * Queries project changes (catch-up event stream) via GET /api/projects/:projectId/changes.
 */
export async function getProjectChangesHttp(
  httpBaseUrl: string,
  cookie: string,
  projectId: string,
  query: { after?: number | string; limit?: number | string } = {}
): Promise<{ status: number; data: any }> {
  const url = new URL(`${httpBaseUrl}/api/projects/${projectId}/changes`);
  if (query.after !== undefined) {
    url.searchParams.set("after", String(query.after));
  }
  if (query.limit !== undefined) {
    url.searchParams.set("limit", String(query.limit));
  }
  const res = await fetch(url.toString(), {
    method: "GET",
    headers: {
      Cookie: cookie,
    },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/**
 * Fetches full board snapshot via GET /api/projects/:projectId/board.
 */
export async function getProjectBoardHttp(
  httpBaseUrl: string,
  cookie: string,
  projectId: string
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${httpBaseUrl}/api/projects/${projectId}/board`, {
    method: "GET",
    headers: {
      Cookie: cookie,
    },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/**
 * Removes a workspace member via DELETE /api/workspaces/:workspaceId/members/:userId.
 */
export async function removeWorkspaceMemberHttp(
  httpBaseUrl: string,
  cookie: string,
  workspaceId: string,
  userId: string
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${httpBaseUrl}/api/workspaces/${workspaceId}/members/${userId}`, {
    method: "DELETE",
    headers: {
      Cookie: cookie,
      Origin: "http://localhost:3000",
      "X-SyncSpace-CSRF": "1",
    },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

/**
 * Adds a workspace member via POST /api/workspaces/:workspaceId/members.
 */
export async function addWorkspaceMemberHttp(
  httpBaseUrl: string,
  cookie: string,
  workspaceId: string,
  email: string,
  role: "admin" | "member" = "member"
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${httpBaseUrl}/api/workspaces/${workspaceId}/members`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
      Origin: "http://localhost:3000",
      "X-SyncSpace-CSRF": "1",
    },
    body: JSON.stringify({ email, role }),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
