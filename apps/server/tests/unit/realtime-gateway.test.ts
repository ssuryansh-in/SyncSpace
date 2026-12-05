import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type * as http from "node:http";
import type * as net from "node:net";
import {
  WebSocketGateway,
  SessionRevalidator,
  ConnectionRegistry,
  parseAllowedOrigins,
  validateOrigin,
  nodeHeadersToWebHeaders,
  rejectUpgrade,
  normalizeSingleOrigin,
  RealtimeErrorCode,
  RealtimeProtocolError,
  BackpressureError,
  DEFAULT_MAX_CONNECTIONS,
} from "../../src/realtime/index.js";
import {
  CloseCode,
  type DeliveryEngineLike,
  type ConnectionContext,
  type LifecycleWebSocket,
} from "../../src/realtime/types.js";
import type { ProjectSubscriber, SubscribeProjectOptions, SubscribeProjectResult } from "../../src/services/delivery.js";
import type { ProjectEvent } from "../../src/db/schema/index.js";

// ============================================================================
// Test Doubles & Mocks
// ============================================================================

class MockNodeSocket extends EventEmitter {
  public writable = true;
  public destroyed = false;
  public writtenData: string[] = [];

  write(chunk: any, cb?: (err?: Error) => void): boolean {
    this.writtenData.push(chunk.toString());
    if (cb) cb();
    return true;
  }

  destroy(): this {
    this.destroyed = true;
    this.writable = false;
    this.emit("close");
    return this;
  }
}

class MockWebSocketClient extends EventEmitter implements LifecycleWebSocket {
  public bufferedAmount = 0;
  public readyState = 1; // 1 = OPEN
  public sentFrames: string[] = [];
  public closeCallCount = 0;
  public closeCode?: number;
  public closeReason?: string;
  public terminateCallCount = 0;
  public pingCallCount = 0;

  send(data: string, cb?: (err?: Error) => void): void {
    this.sentFrames.push(data);
    if (cb) cb();
  }

  close(code?: number, reason?: string): void {
    this.closeCallCount++;
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 2; // CLOSING
    process.nextTick(() => {
      this.readyState = 3; // CLOSED
      this.emit("close", code ?? 1000, Buffer.from(reason ?? ""));
    });
  }

  terminate(): void {
    this.terminateCallCount++;
    this.readyState = 3;
    this.emit("close", 1006, Buffer.from("Abrupt terminate"));
  }

  ping(data?: any, mask?: boolean, cb?: (err?: Error) => void): void {
    this.pingCallCount++;
    if (cb) cb();
  }
}

class MockDeliveryEngine implements DeliveryEngineLike {
  public subscribers = new Map<string, ProjectSubscriber>();
  public subscribeProjectCallCount = 0;
  public unsubscribeProjectCallCount = 0;

  async subscribeProject(
    projectId: string,
    subscriber: ProjectSubscriber,
    _options?: SubscribeProjectOptions
  ): Promise<SubscribeProjectResult> {
    this.subscribeProjectCallCount++;
    this.subscribers.set(projectId, subscriber);
    return { currentSeq: 50 };
  }

  unsubscribeProject(projectId: string, subscriberId: string): void {
    this.unsubscribeProjectCallCount++;
    const sub = this.subscribers.get(projectId);
    if (sub && sub.id === subscriberId) {
      this.subscribers.delete(projectId);
    }
  }

  async emitEvent(projectId: string, event: ProjectEvent): Promise<void> {
    const sub = this.subscribers.get(projectId);
    if (sub) {
      await sub.send(event);
    }
  }
}

function createMockEvent(projectId: string, seq: number): ProjectEvent {
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    projectId,
    seq,
    actorId: "00000000-0000-4000-8000-000000000001",
    eventType: "task.created",
    entityType: "task",
    entityId: "00000000-0000-4000-8000-000000000002",
    payload: { title: `Task ${seq}` },
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

const VALID_PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const FORBIDDEN_PROJECT_ID = "00000000-0000-4000-8000-000000000002";

describe("Stage 5: WebSocket Gateway & Server Integration", () => {
  // ==========================================================================
  // Section A: Origin Validation & Normalization
  // ==========================================================================
  describe("Section A: Origin Validation", () => {
    it("allows standard allowed origin", () => {
      const allowed = parseAllowedOrigins("http://localhost:3000");
      const result = validateOrigin("http://localhost:3000", allowed);
      expect(result.valid).toBe(true);
      expect(result.normalizedOrigin).toBe("http://localhost:3000");
    });

    it("applies default configuration when none is specified", () => {
      const allowed = parseAllowedOrigins(undefined);
      expect(allowed.has("http://localhost:3000")).toBe(true);
      expect(allowed.size).toBe(1);
    });

    it("supports multiple configured origins across comma-separated string, array, and Set", () => {
      const allowed1 = parseAllowedOrigins("http://localhost:3000, https://app.syncspace.dev");
      expect(allowed1.has("http://localhost:3000")).toBe(true);
      expect(allowed1.has("https://app.syncspace.dev")).toBe(true);

      const allowed2 = parseAllowedOrigins(["http://localhost:3000", "https://app.syncspace.dev"]);
      expect(allowed2.has("https://app.syncspace.dev")).toBe(true);

      const allowed3 = parseAllowedOrigins(new Set(["http://localhost:3000", "https://app.syncspace.dev"]));
      expect(allowed3.has("https://app.syncspace.dev")).toBe(true);
    });

    it("rejects missing Origin header", () => {
      const allowed = parseAllowedOrigins();
      const res1 = validateOrigin(undefined, allowed);
      expect(res1.valid).toBe(false);
      expect(res1.reason).toContain("Missing");

      const res2 = validateOrigin("", allowed);
      expect(res2.valid).toBe(false);
    });

    it("rejects null Origin", () => {
      const allowed = parseAllowedOrigins();
      const result = validateOrigin("null", allowed);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("Null origin not allowed");
    });

    it("rejects malformed Origin URLs", () => {
      const allowed = parseAllowedOrigins();
      const result = validateOrigin("://bad-url", allowed);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("Malformed");
    });

    it("rejects credentials embedded in Origin", () => {
      const allowed = parseAllowedOrigins("http://localhost:3000");
      const result = validateOrigin("http://user:pass@localhost:3000", allowed);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("Credentials");
    });

    it("rejects unexpected paths in Origin", () => {
      const allowed = parseAllowedOrigins("http://localhost:3000");
      const result = validateOrigin("http://localhost:3000/api/ws", allowed);
      expect(result.valid).toBe(false);
      expect(result.reason).toContain("Path not permitted");
    });

    it("rejects query strings and hash fragments in Origin", () => {
      const allowed = parseAllowedOrigins("http://localhost:3000");
      const resQuery = validateOrigin("http://localhost:3000?foo=bar", allowed);
      expect(resQuery.valid).toBe(false);

      const resHash = validateOrigin("http://localhost:3000#fragment", allowed);
      expect(resHash.valid).toBe(false);
    });

    it("rejects unexpected schemes (e.g. ftp, ws, javascript)", () => {
      const allowed = parseAllowedOrigins("http://localhost:3000");
      expect(validateOrigin("ftp://localhost:3000", allowed).valid).toBe(false);
      expect(validateOrigin("ws://localhost:3000", allowed).valid).toBe(false);
      expect(validateOrigin("javascript:void(0)", allowed).valid).toBe(false);
    });

    it("rejects similar but non-matching origins without prefix or substring matching", () => {
      const allowed = parseAllowedOrigins("http://localhost:3000");
      expect(validateOrigin("http://localhost:3000.evil.com", allowed).valid).toBe(false);
      expect(validateOrigin("http://evil-localhost:3000", allowed).valid).toBe(false);
      expect(validateOrigin("http://localhost:3001", allowed).valid).toBe(false);
      expect(validateOrigin("https://localhost:3000", allowed).valid).toBe(false);
    });

    it("fails safely when allowlist configuration contains invalid entries", () => {
      expect(() => parseAllowedOrigins("http://localhost:3000, not-a-url")).toThrow();
      expect(() => normalizeSingleOrigin("http://user:pass@localhost:3000")).toThrow();
      expect(() => normalizeSingleOrigin("http://localhost:3000/path")).toThrow();
      expect(() => normalizeSingleOrigin("null")).toThrow();
    });

    it("converts Node headers to Web standard Headers properly", () => {
      const headers = nodeHeadersToWebHeaders({
        cookie: ["syncspace_session=abc", "syncspace_token=xyz"],
        "x-custom": ["val1", "val2"],
        host: "localhost:4000",
      });

      expect(headers.get("cookie")).toBe("syncspace_session=abc; syncspace_token=xyz");
      expect(headers.get("host")).toBe("localhost:4000");
    });
  });

  // ==========================================================================
  // Section B: Upgrade Handling
  // ==========================================================================
  describe("Section B: Upgrade Handling", () => {
    let mockAuth: any;
    let mockEngine: MockDeliveryEngine;
    let gateway: WebSocketGateway;

    beforeEach(() => {
      mockEngine = new MockDeliveryEngine();
      mockAuth = {
        api: {
          getSession: vi.fn(),
        },
      };
      gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
      });
    });

    it("rejects upgrade to incorrect path with 404", async () => {
      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/wrong",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));

      expect(socket.destroyed).toBe(true);
      expect(socket.writtenData[0]).toContain("404 Not Found");
    });

    it("rejects non-GET request method with 405", async () => {
      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "POST",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));

      expect(socket.destroyed).toBe(true);
      expect(socket.writtenData[0]).toContain("405 Method Not Allowed");
    });

    it("rejects missing or invalid Upgrade header with 400", async () => {
      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));

      expect(socket.destroyed).toBe(true);
      expect(socket.writtenData[0]).toContain("400 Bad Request");
    });

    it("rejects invalid Origin with 403 before performing authentication", async () => {
      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://evil.com",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));

      expect(socket.destroyed).toBe(true);
      expect(socket.writtenData[0]).toContain("403 Forbidden");
      expect(mockAuth.api.getSession).not.toHaveBeenCalled(); // Auth never touched!
    });

    it("rejects unauthenticated request with 401 when getSession returns null", async () => {
      mockAuth.api.getSession.mockResolvedValue(null);

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));

      expect(socket.destroyed).toBe(true);
      expect(socket.writtenData[0]).toContain("401 Unauthorized");
    });

    it("rejects with 500 when authentication infrastructure throws an error", async () => {
      mockAuth.api.getSession.mockRejectedValue(new Error("Database connection down"));

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));

      expect(socket.destroyed).toBe(true);
      expect(socket.writtenData[0]).toContain("500 Internal Server Error");
    });

    it("upgrades successfully and registers connection in registry on valid credentials", async () => {
      mockAuth.api.getSession.mockResolvedValue({
        user: { id: "user-1", email: "user@example.com" },
        session: { id: "session-1" },
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation((req: any, socket: any, head: any, cb: any) => {
        cb(fakeWs);
      });

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));

      expect(gateway.activeConnectionsCount).toBe(1);
      const conn = gateway.registry.getAll()[0]!;
      expect(conn.userId).toBe("user-1");
      expect(conn.lifecycle.isOpen).toBe(true);
    });

    it("cleans up resources and does not leak if socket closes during initialization", async () => {
      mockAuth.api.getSession.mockResolvedValue({
        user: { id: "user-1" },
        session: { id: "session-1" },
      });

      const fakeWs = new MockWebSocketClient();
      // Socket closes right before handleUpgrade returns
      fakeWs.readyState = 3; // CLOSED

      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation((req: any, socket: any, head: any, cb: any) => {
        cb(fakeWs);
      });

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));

      // Must not leak in registry
      expect(gateway.activeConnectionsCount).toBe(0);
    });
  });

  // ==========================================================================
  // Section C: Protocol Message Routing
  // ==========================================================================
  describe("Section C: Protocol Routing", () => {
    let mockAuth: any;
    let mockEngine: MockDeliveryEngine;
    let gateway: WebSocketGateway;
    let fakeWs: MockWebSocketClient;

    beforeEach(async () => {
      mockEngine = new MockDeliveryEngine();
      mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue({
            user: { id: "user-123" },
            session: { id: "sess-1" },
          }),
        },
      };

      gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
        resolveWorkspaceId: async (projId) => {
          if (projId === VALID_PROJECT_ID) return "ws-1";
          return null; // Forbidden / non-existent
        },
      });

      fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation((req: any, socket: any, head: any, cb: any) => {
        cb(fakeWs);
      });

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));
    });

    it("handles valid subscribe message by registering subscription and enqueuing ACK", async () => {
      fakeWs.emit(
        "message",
        Buffer.from(JSON.stringify({ action: "subscribe", projectId: VALID_PROJECT_ID }))
      );

      // Yield event loop
      await new Promise((r) => setTimeout(r, 20));

      expect(mockEngine.subscribeProjectCallCount).toBe(1);
      expect(fakeWs.sentFrames.length).toBe(1);
      const frame = JSON.parse(fakeWs.sentFrames[0]!);
      expect(frame.type).toBe("subscribed");
      expect(frame.projectId).toBe(VALID_PROJECT_ID);
      expect(frame.currentSeq).toBe(50);
    });

    it("rejects unauthorized project subscription with FORBIDDEN error frame", async () => {
      fakeWs.emit(
        "message",
        Buffer.from(JSON.stringify({ action: "subscribe", projectId: FORBIDDEN_PROJECT_ID }))
      );

      await new Promise((r) => setTimeout(r, 20));

      expect(fakeWs.sentFrames.length).toBe(1);
      const frame = JSON.parse(fakeWs.sentFrames[0]!);
      expect(frame.type).toBe("error");
      expect(frame.code).toBe("FORBIDDEN");
    });

    it("handles valid unsubscribe message and enqueues unsubscribed confirmation", async () => {
      // First subscribe
      fakeWs.emit(
        "message",
        Buffer.from(JSON.stringify({ action: "subscribe", projectId: VALID_PROJECT_ID }))
      );
      await new Promise((r) => setTimeout(r, 20));

      // Now unsubscribe
      fakeWs.emit(
        "message",
        Buffer.from(JSON.stringify({ action: "unsubscribe", projectId: VALID_PROJECT_ID }))
      );
      await new Promise((r) => setTimeout(r, 20));

      expect(mockEngine.unsubscribeProjectCallCount).toBe(1);
      expect(fakeWs.sentFrames.length).toBe(2);
      const unsubFrame = JSON.parse(fakeWs.sentFrames[1]!);
      expect(unsubFrame.type).toBe("unsubscribed");
      expect(unsubFrame.projectId).toBe(VALID_PROJECT_ID);
    });

    it("handles application ping message and enqueues pong with timestamp", async () => {
      const pingTime = 1700000000000;
      fakeWs.emit(
        "message",
        Buffer.from(JSON.stringify({ action: "ping", timestamp: pingTime }))
      );

      await new Promise((r) => setTimeout(r, 10));

      expect(fakeWs.sentFrames.length).toBe(1);
      const pongFrame = JSON.parse(fakeWs.sentFrames[0]!);
      expect(pongFrame.type).toBe("pong");
      expect(pongFrame.timestamp).toBe(pingTime);
    });

    it("handles malformed JSON by returning MALFORMED_JSON error frame without throwing", async () => {
      fakeWs.emit("message", Buffer.from("not-valid-json{{{"));

      await new Promise((r) => setTimeout(r, 10));

      expect(fakeWs.sentFrames.length).toBe(1);
      const errFrame = JSON.parse(fakeWs.sentFrames[0]!);
      expect(errFrame.type).toBe("error");
      expect(errFrame.code).toBe(RealtimeErrorCode.MALFORMED_JSON);
    });

    it("handles schema validation error by returning INVALID_FRAME error frame", async () => {
      fakeWs.emit(
        "message",
        Buffer.from(JSON.stringify({ action: "unknown_action", extra: 123 }))
      );

      await new Promise((r) => setTimeout(r, 10));

      expect(fakeWs.sentFrames.length).toBe(1);
      const errFrame = JSON.parse(fakeWs.sentFrames[0]!);
      expect(errFrame.type).toBe("error");
      expect(errFrame.code).toBe(RealtimeErrorCode.INVALID_FRAME);
    });

    it("rejects binary WebSocket frames with INVALID_FRAME error frame", async () => {
      fakeWs.emit("message", Buffer.from([0x01, 0x02, 0x03]), true);

      await new Promise((r) => setTimeout(r, 10));

      expect(fakeWs.sentFrames.length).toBe(1);
      const errFrame = JSON.parse(fakeWs.sentFrames[0]!);
      expect(errFrame.type).toBe("error");
      expect(errFrame.code).toBe(RealtimeErrorCode.INVALID_FRAME);
      expect(errFrame.message).toContain("Binary");
    });

    it("delivers domain events from DeliveryEngine in strict sequence", async () => {
      fakeWs.emit(
        "message",
        Buffer.from(JSON.stringify({ action: "subscribe", projectId: VALID_PROJECT_ID }))
      );
      await new Promise((r) => setTimeout(r, 20));

      // Deliver domain event
      await mockEngine.emitEvent(VALID_PROJECT_ID, createMockEvent(VALID_PROJECT_ID, 51));

      expect(fakeWs.sentFrames.length).toBe(2);
      const eventFrame = JSON.parse(fakeWs.sentFrames[1]!);
      expect(eventFrame.type).toBe("event");
      expect(eventFrame.event.seq).toBe(51);
      expect(eventFrame.event.createdAt).toBe("2026-01-01T00:00:00.000Z");
    });
  });

  // ==========================================================================
  // Section D: Session Supervision & Periodic Revalidation
  // ==========================================================================
  describe("Section D: Session Supervision", () => {
    it("keeps session active when periodic revalidation succeeds", async () => {
      const socket = new MockWebSocketClient();
      const writer = new (await import("../../src/realtime/connection-writer.js")).ConnectionWriter({ socket });
      const lifecycle = new (await import("../../src/realtime/connection-lifecycle.js")).ConnectionLifecycle({ socket, writer });

      let callCount = 0;
      const revalidator = new SessionRevalidator({
        connectionId: "conn-1",
        lifecycle,
        intervalMs: 50,
        revalidateSession: async () => {
          callCount++;
          return { valid: true };
        },
      });

      // Let interval trigger twice
      await new Promise((r) => setTimeout(r, 130));

      expect(callCount).toBeGreaterThanOrEqual(2);
      expect(lifecycle.isOpen).toBe(true);

      revalidator.stop();
    });

    it("terminates connection with CloseCode.SESSION_REVOKED when session becomes invalid", async () => {
      const socket = new MockWebSocketClient();
      const writer = new (await import("../../src/realtime/connection-writer.js")).ConnectionWriter({ socket });
      const lifecycle = new (await import("../../src/realtime/connection-lifecycle.js")).ConnectionLifecycle({ socket, writer });

      const revalidator = new SessionRevalidator({
        connectionId: "conn-1",
        lifecycle,
        intervalMs: 30,
        revalidateSession: async () => {
          return { valid: false };
        },
      });

      await new Promise((r) => setTimeout(r, 60));

      expect(lifecycle.isClosing || lifecycle.isTerminal).toBe(true);
      expect(socket.closeCode).toBe(CloseCode.SESSION_REVOKED);

      revalidator.stop();
    });

    it("enforces single-flight revalidation: ignores overlapping calls", async () => {
      const socket = new MockWebSocketClient();
      const writer = new (await import("../../src/realtime/connection-writer.js")).ConnectionWriter({ socket });
      const lifecycle = new (await import("../../src/realtime/connection-lifecycle.js")).ConnectionLifecycle({ socket, writer });

      let slowPromiseResolve!: () => void;
      const slowPromise = new Promise<{ valid: boolean }>((res) => {
        slowPromiseResolve = () => res({ valid: true });
      });

      let invocationCount = 0;
      const revalidator = new SessionRevalidator({
        connectionId: "conn-1",
        lifecycle,
        autoStart: false,
        revalidateSession: async () => {
          invocationCount++;
          return slowPromise;
        },
      });

      // Fire first revalidation (holds on slowPromise)
      const p1 = revalidator.revalidate();
      expect(revalidator.isRevalidating).toBe(true);

      // Concurrent second revalidation while first is in flight
      const p2 = revalidator.revalidate();
      expect(await p2).toBe(false); // Rejected by single-flight check!
      expect(invocationCount).toBe(1);

      // Complete slow promise
      slowPromiseResolve();
      expect(await p1).toBe(true);
      expect(revalidator.isRevalidating).toBe(false);

      revalidator.stop();
    });

    it("tolerates transient infrastructure errors up to maxConsecutiveFailures before disconnecting", async () => {
      const socket = new MockWebSocketClient();
      const writer = new (await import("../../src/realtime/connection-writer.js")).ConnectionWriter({ socket });
      const lifecycle = new (await import("../../src/realtime/connection-lifecycle.js")).ConnectionLifecycle({ socket, writer });

      let attempts = 0;
      const revalidator = new SessionRevalidator({
        connectionId: "conn-1",
        lifecycle,
        autoStart: false,
        maxConsecutiveFailures: 3,
        revalidateSession: async () => {
          attempts++;
          return { valid: false, error: new Error("DB timeout") };
        },
      });

      // Fail 1: tolerated
      await revalidator.revalidate();
      expect(lifecycle.isOpen).toBe(true);
      expect(revalidator.consecutiveFailures).toBe(1);

      // Fail 2: tolerated
      await revalidator.revalidate();
      expect(lifecycle.isOpen).toBe(true);
      expect(revalidator.consecutiveFailures).toBe(2);

      // Fail 3: limit reached -> disconnects with AUTH_TIMEOUT
      await revalidator.revalidate();
      expect(lifecycle.isClosing || lifecycle.isTerminal).toBe(true);
      expect(socket.closeCode).toBe(CloseCode.AUTH_TIMEOUT);

      revalidator.stop();
    });

    it("ignores late asynchronous completion if connection closed during revalidation", async () => {
      const socket = new MockWebSocketClient();
      const writer = new (await import("../../src/realtime/connection-writer.js")).ConnectionWriter({ socket });
      const lifecycle = new (await import("../../src/realtime/connection-lifecycle.js")).ConnectionLifecycle({ socket, writer });

      let resolveSlow!: () => void;
      const slow = new Promise<{ valid: boolean }>((r) => {
        resolveSlow = () => r({ valid: false });
      });

      const revalidator = new SessionRevalidator({
        connectionId: "conn-1",
        lifecycle,
        autoStart: false,
        revalidateSession: async () => slow,
      });

      const revalPromise = revalidator.revalidate();

      // Teardown occurs while slow promise is still in-flight
      revalidator.stop();
      lifecycle.markTerminal("Client disconnect");

      // Now resolve late
      resolveSlow();
      const result = await revalPromise;

      expect(result).toBe(false);
      expect(revalidator.isStopped).toBe(true);
    });
  });

  // ==========================================================================
  // Section E: Connection Registry & Graceful Shutdown
  // ==========================================================================
  describe("Section E: Connection Registry & Shutdown", () => {
    it("registers and unregisters connections cleanly", () => {
      const registry = new ConnectionRegistry();
      const mockCtx: any = { id: "conn-1" };

      expect(registry.register(mockCtx)).toBe(true);
      expect(registry.size).toBe(1);
      expect(registry.has("conn-1")).toBe(true);
      expect(registry.get("conn-1")).toBe(mockCtx);

      // Duplicate registration rejected
      expect(registry.register(mockCtx)).toBe(false);

      // Unregister
      expect(registry.unregister("conn-1", mockCtx)).toBe(true);
      expect(registry.size).toBe(0);
    });

    it("ignores stale unregister callbacks with mismatched context references", () => {
      const registry = new ConnectionRegistry();
      const ctxOld: any = { id: "conn-1", instance: 1 };
      const ctxNew: any = { id: "conn-1", instance: 2 };

      registry.register(ctxNew);

      // Attempt to unregister using stale reference from ctxOld
      const unreg = registry.unregister("conn-1", ctxOld);
      expect(unreg).toBe(false);
      expect(registry.has("conn-1")).toBe(true);
      expect(registry.get("conn-1")).toBe(ctxNew);
    });

    it("shuts down gateway cleanly: closes active connections and prevents new upgrades", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue({
            user: { id: "user-1" },
            session: { id: "sess-1" },
          }),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation((req: any, socket: any, head: any, cb: any) => {
        cb(fakeWs);
      });

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(req as http.IncomingMessage, socket as any, Buffer.alloc(0));
      expect(gateway.activeConnectionsCount).toBe(1);

      // Initiate shutdown
      await gateway.shutdown(500);

      expect(gateway.isShuttingDown).toBe(true);
      expect(fakeWs.closeCode).toBe(CloseCode.GOING_AWAY);
      expect(gateway.activeConnectionsCount).toBe(0);

      // Subsequent upgrade rejected with 503
      const newSocket = new MockNodeSocket();
      await gateway.handleUpgrade(req as http.IncomingMessage, newSocket as any, Buffer.alloc(0));
      expect(newSocket.writtenData[0]).toContain("503 Service Unavailable");
    });
  });

  // ==========================================================================
  // Section F: Live HTTP Server Upgrade & TCP Network Integration
  // ==========================================================================
  describe("Section F: Live HTTP Server Upgrade & TCP Network Integration", () => {
    it(
      "connects, exchanges ping/pong over loopback network socket, and gracefully drains on server stop",
      async () => {
        const { startServer } = await import("../../src/server.js");
        const { WebSocket: LiveWebSocket } = await import("ws");

        const mockEngine = new MockDeliveryEngine();
        const mockAuth = {
          api: {
            getSession: vi.fn().mockResolvedValue({
              user: { id: "live-user-1" },
              session: { id: "live-session-1" },
            }),
          },
        };

        const gateway = new WebSocketGateway({
          auth: mockAuth,
          deliveryEngine: mockEngine,
          allowedOrigins: "http://localhost:3000",
          resolveWorkspaceId: async (pid) => (pid === VALID_PROJECT_ID ? "ws-1" : null),
        });

        const handle = await startServer({
          config: {
            NODE_ENV: "test",
            PORT: 0,
            HOST: "127.0.0.1",
          },
          gateway,
          shutdownTimeoutMs: 1000,
          registerSignalHandlers: false,
        });

      try {
        expect(handle.port).toBeGreaterThan(0);

        // 1. Connect real live WebSocket client over loopback TCP
        const wsClient = new LiveWebSocket(`ws://127.0.0.1:${handle.port}/api/ws`, {
          headers: {
            origin: "http://localhost:3000",
            cookie: "syncspace_session=live-session-token",
          },
        });

        await new Promise<void>((resolve, reject) => {
          wsClient.once("open", () => resolve());
          wsClient.once("error", (err) => reject(err));
        });

        expect(gateway.activeConnectionsCount).toBe(1);

        // 2. Exchange application ping/pong over the wire
        const pongReceivedPromise = new Promise<any>((resolve) => {
          wsClient.on("message", (data) => {
            const parsed = JSON.parse(data.toString());
            if (parsed.type === "pong") {
              resolve(parsed);
            }
          });
        });

        wsClient.send(JSON.stringify({ action: "ping", timestamp: 123456789 }));
        const pong = await pongReceivedPromise;
        expect(pong.type).toBe("pong");
        expect(pong.timestamp).toBe(123456789);

        // 3. Graceful shutdown on server stop
        const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
          wsClient.once("close", (code, reason) => {
            resolve({ code, reason: reason.toString() });
          });
        });

        await handle.stop();
        const closeResult = await closePromise;
        expect(closeResult.code).toBe(CloseCode.GOING_AWAY);
        expect(gateway.activeConnectionsCount).toBe(0);
      } finally {
        await handle.stop();
      }
    }, 15_000);

    it(
      "rejects live HTTP upgrade when Origin header is unauthorized",
      async () => {
        const { startServer } = await import("../../src/server.js");
        const { WebSocket: LiveWebSocket } = await import("ws");

        const mockEngine = new MockDeliveryEngine();
        const mockAuth = {
          api: {
            getSession: vi.fn(),
          },
        };

        const gateway = new WebSocketGateway({
          auth: mockAuth,
          deliveryEngine: mockEngine,
          allowedOrigins: "http://localhost:3000",
        });

        const handle = await startServer({
          config: {
            NODE_ENV: "test",
            PORT: 0,
            HOST: "127.0.0.1",
          },
          gateway,
          shutdownTimeoutMs: 1000,
          registerSignalHandlers: false,
        });

        try {
          const wsClient = new LiveWebSocket(`ws://127.0.0.1:${handle.port}/api/ws`, {
            headers: {
              origin: "http://evil.attacker.com",
            },
          });

          const error = await new Promise<any>((resolve) => {
            wsClient.once("error", (err) => resolve(err));
          });

          expect(error).toBeDefined();
          // HTTP 403 Forbidden received from server
          expect(error.message).toContain("403");
        } finally {
          await handle.stop();
        }
      },
      15_000
    );
  });

  // ==========================================================================
  // Section G: Finding A — Shutdown Admission Race & Post-Async Validation
  // ==========================================================================
  describe("Section G: Finding A — Shutdown Admission Race", () => {
    it("rejects upgrade with 503 and prevents registration when shutdown begins during asynchronous authentication", async () => {
      let resolveAuth!: (val: any) => void;
      const pendingAuthPromise = new Promise<any>((resolve) => {
        resolveAuth = resolve;
      });

      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockImplementation(() => pendingAuthPromise),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
      });

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      // 1. Start upgrade handling with authentication held pending
      const upgradePromise = gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );

      // Verify capacity is reserved in-flight
      expect(gateway.pendingReservationsCount).toBe(1);
      expect(gateway.activeConnectionsCount).toBe(0);

      // 2. Begin gateway shutdown while auth is awaiting
      const shutdownPromise = gateway.shutdown(500);
      expect(gateway.isShuttingDown).toBe(true);

      // 3. Resolve authentication with valid session
      resolveAuth({
        user: { id: "user-late" },
        session: { id: "sess-late" },
      });

      await Promise.all([upgradePromise, shutdownPromise]);

      // 4. Verify request was rejected with 503 and no WebSocket was admitted
      expect(socket.destroyed).toBe(true);
      expect(
        socket.writtenData.some((chunk) =>
          chunk.includes("503 Service Unavailable")
        )
      ).toBe(true);
      expect(
        socket.writtenData.some((chunk) =>
          chunk.includes("Server is shutting down")
        )
      ).toBe(true);

      // 5. Verify the registry remains completely empty
      expect(gateway.activeConnectionsCount).toBe(0);
      expect(gateway.pendingReservationsCount).toBe(0);
    });

    it("rejects admission and closes socket if shutdown occurs between handshake and initialization", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue({
            user: { id: "user-race" },
            session: { id: "sess-race" },
          }),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
        (req: any, socket: any, head: any, cb: any) => {
          // Simulate shutdown initiating right at the moment handleUpgrade triggers the callback
          (gateway as any)._isShuttingDown = true;
          cb(fakeWs);
        }
      );

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );

      // Socket must be closed with GOING_AWAY, never registered
      expect(fakeWs.closeCode).toBe(CloseCode.GOING_AWAY);
      expect(gateway.activeConnectionsCount).toBe(0);
      expect(gateway.pendingReservationsCount).toBe(0);
    });

    it("allows ordinary upgrade to succeed when shutdown has not begun", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue({
            user: { id: "user-normal" },
            session: { id: "sess-normal" },
          }),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
        (req: any, socket: any, head: any, cb: any) => {
          cb(fakeWs);
        }
      );

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );

      expect(gateway.activeConnectionsCount).toBe(1);
      expect(gateway.pendingReservationsCount).toBe(0);
    });
  });

  // ==========================================================================
  // Section H: Finding B — Inbound Backpressure Termination
  // ==========================================================================
  describe("Section H: Finding B — Inbound Backpressure Termination", () => {
    it("terminates connection abruptly when inbound message handling encounters BackpressureError without enqueuing INTERNAL_ERROR", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue({
            user: { id: "user-bp" },
            session: { id: "sess-bp" },
          }),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
        resolveWorkspaceId: async () => "ws-1",
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
        (req: any, socket: any, head: any, cb: any) => {
          cb(fakeWs);
        }
      );

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );
      const conn = gateway.registry.getAll()[0]!;

      // Mock coordinator.subscribe to throw BackpressureError
      const bpError = new BackpressureError("Queue byte limit breached");
      vi.spyOn(conn.coordinator, "subscribe").mockRejectedValue(bpError);
      const terminateSpy = vi.spyOn(conn.lifecycle, "terminateAbrupt");
      const enqueueSpy = vi.spyOn(conn.writer, "enqueue");

      fakeWs.emit(
        "message",
        Buffer.from(
          JSON.stringify({ action: "subscribe", projectId: VALID_PROJECT_ID })
        )
      );

      // Yield event loop
      await new Promise((r) => setTimeout(r, 20));

      expect(terminateSpy).toHaveBeenCalledWith(bpError);
      // Ensure NO additional INTERNAL_ERROR was enqueued into the congested writer
      expect(enqueueSpy).not.toHaveBeenCalled();
      expect(fakeWs.sentFrames.length).toBe(0);
    });

    it("terminates abruptly when error frame enqueue fails due to BackpressureError", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue({
            user: { id: "user-bp2" },
            session: { id: "sess-bp2" },
          }),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
        (req: any, socket: any, head: any, cb: any) => {
          cb(fakeWs);
        }
      );

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );
      const conn = gateway.registry.getAll()[0]!;

      const bpError = new BackpressureError("Writer queue saturated");
      vi.spyOn(conn.writer, "enqueue").mockRejectedValue(bpError);
      const terminateSpy = vi.spyOn(conn.lifecycle, "terminateAbrupt");

      // Send invalid JSON frame which triggers error frame enqueue
      fakeWs.emit("message", Buffer.from("invalid-json{"));
      await new Promise((r) => setTimeout(r, 20));

      expect(terminateSpy).toHaveBeenCalledWith(bpError);
    });

    it("ordinary protocol errors continue to return intended error frames without abrupt termination", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue({
            user: { id: "user-normal-err" },
            session: { id: "sess-normal-err" },
          }),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
        (req: any, socket: any, head: any, cb: any) => {
          cb(fakeWs);
        }
      );

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );
      const conn = gateway.registry.getAll()[0]!;
      const terminateSpy = vi.spyOn(conn.lifecycle, "terminateAbrupt");

      // Send unknown action frame
      fakeWs.emit(
        "message",
        Buffer.from(JSON.stringify({ action: "unknown_test_action" }))
      );
      await new Promise((r) => setTimeout(r, 20));

      expect(terminateSpy).not.toHaveBeenCalled();
      expect(fakeWs.sentFrames.length).toBe(1);
      const parsed = JSON.parse(fakeWs.sentFrames[0]!);
      expect(parsed.type).toBe("error");
      expect(parsed.code).toBe(RealtimeErrorCode.INVALID_FRAME);
    });
  });

  // ==========================================================================
  // Section I: Finding C — Maximum Active Connections & Capacity Accounting
  // ==========================================================================
  describe("Section I: Finding C — Max Active Connections", () => {
    it("allows connections up to maxConnections and rejects subsequent upgrades with 503", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue({
            user: { id: "user-1" },
            session: { id: "sess-1" },
          }),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
        maxConnections: 1,
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
        (req: any, socket: any, head: any, cb: any) => {
          cb(fakeWs);
        }
      );

      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      // 1. First connection succeeds
      const socket1 = new MockNodeSocket();
      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket1 as any,
        Buffer.alloc(0)
      );
      expect(gateway.activeConnectionsCount).toBe(1);
      expect(gateway.pendingReservationsCount).toBe(0);

      // 2. Second connection is rejected with 503
      const socket2 = new MockNodeSocket();
      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket2 as any,
        Buffer.alloc(0)
      );
      expect(socket2.destroyed).toBe(true);
      expect(socket2.writtenData[0]).toContain("503 Service Unavailable");
      expect(socket2.writtenData[0]).toContain("Connection capacity reached");
      expect(gateway.activeConnectionsCount).toBe(1);

      // 3. Close the first connection: capacity is released
      fakeWs.close();
      // Wait a tick for close event propagation
      await new Promise((r) => setTimeout(r, 10));
      expect(gateway.activeConnectionsCount).toBe(0);
      expect(gateway.pendingReservationsCount).toBe(0);

      // 4. Subsequent upgrade now succeeds
      const socket3 = new MockNodeSocket();
      const fakeWs3 = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
        (r: any, s: any, h: any, cb: any) => {
          cb(fakeWs3);
        }
      );
      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket3 as any,
        Buffer.alloc(0)
      );
      expect(gateway.activeConnectionsCount).toBe(1);
    });

    it("accounts for in-flight pending reservations to prevent concurrent upgrade capacity bypass", async () => {
      let resolveAuth1!: (val: any) => void;
      const authPromise1 = new Promise((r) => {
        resolveAuth1 = r;
      });

      let resolveAuth2!: (val: any) => void;
      const authPromise2 = new Promise((r) => {
        resolveAuth2 = r;
      });

      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi
            .fn()
            .mockImplementationOnce(() => authPromise1)
            .mockImplementationOnce(() => authPromise2)
            .mockResolvedValue({ user: { id: "u3" }, session: { id: "s3" } }),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
        maxConnections: 2,
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
        (req: any, socket: any, head: any, cb: any) => {
          cb(fakeWs);
        }
      );

      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      const socket1 = new MockNodeSocket();
      const socket2 = new MockNodeSocket();
      const socket3 = new MockNodeSocket();

      // Launch 1 and 2 concurrently (both hold on auth)
      const p1 = gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket1 as any,
        Buffer.alloc(0)
      );
      const p2 = gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket2 as any,
        Buffer.alloc(0)
      );

      expect(gateway.pendingReservationsCount).toBe(2);
      expect(gateway.totalAdmittedCount).toBe(2);

      // Launch 3: capacity is 2, so 3 must immediately be rejected with 503
      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket3 as any,
        Buffer.alloc(0)
      );
      expect(socket3.writtenData[0]).toContain("503 Service Unavailable");
      expect(socket3.writtenData[0]).toContain("Connection capacity reached");

      // Resolve 1 and 2
      resolveAuth1({ user: { id: "u1" }, session: { id: "s1" } });
      resolveAuth2({ user: { id: "u2" }, session: { id: "s2" } });
      await Promise.all([p1, p2]);

      expect(gateway.activeConnectionsCount).toBe(2);
      expect(gateway.pendingReservationsCount).toBe(0);
    });

    it("releases reservation on authentication failure", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue(null), // Unauthenticated
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
        maxConnections: 1,
      });

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );

      expect(socket.writtenData[0]).toContain("401 Unauthorized");
      expect(gateway.pendingReservationsCount).toBe(0);
      expect(gateway.activeConnectionsCount).toBe(0);
    });

    it("releases reservation on Origin rejection", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn(),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
        maxConnections: 1,
      });

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://forbidden.com",
        },
      };

      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );

      expect(socket.writtenData[0]).toContain("403 Forbidden");
      expect(gateway.pendingReservationsCount).toBe(0);
      expect(gateway.activeConnectionsCount).toBe(0);
    });

    it("releases reservation when socket is closed by client during async authentication", async () => {
      let resolveAuth!: (val: any) => void;
      const pendingAuthPromise = new Promise((resolve) => {
        resolveAuth = resolve;
      });

      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockImplementation(() => pendingAuthPromise),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
        maxConnections: 1,
      });

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      const upgradePromise = gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );
      expect(gateway.pendingReservationsCount).toBe(1);

      // Client socket aborts / closes during async auth
      socket.destroy();
      expect(gateway.pendingReservationsCount).toBe(0);

      resolveAuth({ user: { id: "u1" }, session: { id: "s1" } });
      await upgradePromise;

      expect(gateway.pendingReservationsCount).toBe(0);
      expect(gateway.activeConnectionsCount).toBe(0);
    });

    it("validates maxConnections and applies DEFAULT_MAX_CONNECTIONS fallback", () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = { api: { getSession: vi.fn() } };

      const defaultGateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
      });
      expect(defaultGateway.maxConnections).toBe(DEFAULT_MAX_CONNECTIONS);
      expect(defaultGateway.maxConnections).toBe(1000);

      expect(() => {
        new WebSocketGateway({
          auth: mockAuth,
          deliveryEngine: mockEngine,
          maxConnections: 0,
        });
      }).toThrow(TypeError);

      expect(() => {
        new WebSocketGateway({
          auth: mockAuth,
          deliveryEngine: mockEngine,
          maxConnections: -10,
        });
      }).toThrow(TypeError);

      expect(() => {
        new WebSocketGateway({
          auth: mockAuth,
          deliveryEngine: mockEngine,
          maxConnections: 3.14,
        });
      }).toThrow(TypeError);
    });
  });

  // ==========================================================================
  // Section J: ConnectionWriter Callback Wiring (Drain, Failure & Idempotency)
  // ==========================================================================
  describe("Section J: ConnectionWriter Callback Wiring", () => {
    it("notifies lifecycle on writer drain during graceful shutdown without waiting full drainTimeoutMs", async () => {
      vi.useFakeTimers();
      try {
        const mockEngine = new MockDeliveryEngine();
        const mockAuth = {
          api: {
            getSession: vi.fn().mockResolvedValue({
              user: { id: "user-1" },
              session: { id: "sess-1" },
            }),
          },
        };

        const gateway = new WebSocketGateway({
          auth: mockAuth,
          deliveryEngine: mockEngine,
          allowedOrigins: "http://localhost:3000",
          limits: {
            lifecycle: {
              drainTimeoutMs: 5_000,
              closeHandshakeTimeoutMs: 1_000,
            },
            heartbeat: {
              intervalMs: 60_000,
              timeoutMs: 60_000,
            },
            sessionRevalidationIntervalMs: 60_000,
            shutdownTimeoutMs: 5_000,
          },
        });

        const fakeWs = new MockWebSocketClient();
        const pendingCallbacks: Array<(err?: Error) => void> = [];
        fakeWs.send = (data: string, cb?: (err?: Error) => void) => {
          fakeWs.sentFrames.push(data);
          if (cb) {
            pendingCallbacks.push(cb);
          }
        };

        vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
          (_req: any, _socket: any, _head: any, cb: any) => {
            cb(fakeWs);
          }
        );

        const socket = new MockNodeSocket();
        const req: Partial<http.IncomingMessage> = {
          method: "GET",
          url: "/api/ws",
          headers: {
            upgrade: "websocket",
            origin: "http://localhost:3000",
          },
        };

        await gateway.handleUpgrade(
          req as http.IncomingMessage,
          socket as any,
          Buffer.alloc(0)
        );

        const conn = gateway.registry.getAll()[0]!;
        const handleWriterDrainedSpy = vi.spyOn(
          conn.lifecycle,
          "handleWriterDrained"
        );

        // Enqueue 2 frames: op1 enters in-flight, op2 sits in writeQueue
        const p1 = conn.writer.enqueue({ type: "pong", timestamp: 1 });
        const p2 = conn.writer.enqueue({ type: "pong", timestamp: 2 });
        expect(conn.writer.inFlightOperation).not.toBeNull();
        expect(conn.writer.queueLength).toBe(1);

        // Begin graceful shutdown while writer still has buffered writes
        const shutdownPromise = gateway.shutdown();
        expect(conn.lifecycle.isClosing).toBe(true);
        expect(conn.lifecycle.hasActiveDrainTimer).toBe(true);
        expect(fakeWs.closeCallCount).toBe(0);

        // Advance only slightly (far less than 5,000ms drainTimeoutMs)
        await vi.advanceTimersByTimeAsync(100);
        expect(fakeWs.closeCallCount).toBe(0);
        expect(conn.lifecycle.hasActiveDrainTimer).toBe(true);

        // Flush pending sends -> writer drains and immediately triggers handleWriterDrained()
        expect(pendingCallbacks.length).toBe(1);
        pendingCallbacks[0]!();
        await p1;

        expect(pendingCallbacks.length).toBe(2);
        pendingCallbacks[1]!();
        await p2;

        expect(handleWriterDrainedSpy).toHaveBeenCalledTimes(1);
        expect(conn.lifecycle.hasActiveDrainTimer).toBe(false);
        expect(fakeWs.closeCallCount).toBe(1);
        expect(fakeWs.closeCode).toBe(CloseCode.GOING_AWAY);

        // Advance 1ms so MockWebSocketClient's nextTick close emission runs
        await vi.advanceTimersByTimeAsync(1);
        await shutdownPromise;

        expect(gateway.activeConnectionsCount).toBe(0);
        expect(conn.writer.connectionPendingBytes).toBe(0);
        expect(conn.lifecycle.isCleanupCompleted()).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("propagates writer timeout failure promptly to lifecycle abrupt termination without waiting for heartbeat", async () => {
      vi.useFakeTimers();
      try {
        const mockEngine = new MockDeliveryEngine();
        const mockAuth = {
          api: {
            getSession: vi.fn().mockResolvedValue({
              user: { id: "user-1" },
              session: { id: "sess-1" },
            }),
          },
        };

        const gateway = new WebSocketGateway({
          auth: mockAuth,
          deliveryEngine: mockEngine,
          allowedOrigins: "http://localhost:3000",
          resolveWorkspaceId: async () => "ws-1",
          limits: {
            writer: { writeTimeoutMs: 500 },
            heartbeat: {
              intervalMs: 60_000,
              timeoutMs: 60_000,
            },
            sessionRevalidationIntervalMs: 60_000,
          },
        });

        const fakeWs = new MockWebSocketClient();

        vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
          (_req: any, _socket: any, _head: any, cb: any) => {
            cb(fakeWs);
          }
        );

        const socket = new MockNodeSocket();
        const req: Partial<http.IncomingMessage> = {
          method: "GET",
          url: "/api/ws",
          headers: {
            upgrade: "websocket",
            origin: "http://localhost:3000",
          },
        };

        await gateway.handleUpgrade(
          req as http.IncomingMessage,
          socket as any,
          Buffer.alloc(0)
        );

        const conn = gateway.registry.getAll()[0]!;
        const unregisterSpy = vi.spyOn(gateway.registry, "unregister");
        const terminateAbruptSpy = vi.spyOn(conn.lifecycle, "terminateAbrupt");
        await conn.coordinator.subscribe({
          action: "subscribe",
          projectId: VALID_PROJECT_ID,
        });

        // Simulate hung transport send that never invokes callback
        fakeWs.send = (data: string, _cb?: (err?: Error) => void) => {
          fakeWs.sentFrames.push(data);
        };

        const writePromise = conn.writer.enqueue({ type: "pong", timestamp: 42 });
        const writeExpectation = expect(writePromise).rejects.toThrow(
          "Write operation timed out after 500ms"
        );

        // Just before timeout expires, connection remains open
        await vi.advanceTimersByTimeAsync(499);
        expect(conn.lifecycle.isOpen).toBe(true);
        expect(gateway.activeConnectionsCount).toBe(1);

        // At writeTimeoutMs (500ms, far earlier than 60s heartbeat), lifecycle terminates abruptly
        await vi.advanceTimersByTimeAsync(1);
        await writeExpectation;

        expect(terminateAbruptSpy).toHaveBeenCalledTimes(1);
        expect(terminateAbruptSpy.mock.calls[0]?.[0]).toBeInstanceOf(Error);
        expect(terminateAbruptSpy.mock.calls[0]?.[0]?.message).toContain(
          "timed out after 500ms"
        );

        expect(conn.writer.isFailed).toBe(true);
        expect(conn.writer.connectionPendingBytes).toBe(0);
        expect(conn.lifecycle.isTerminal).toBe(true);
        expect(conn.lifecycle.closeInitiator).toBe("ABRUPT_FAILURE");
        expect(fakeWs.terminateCallCount).toBe(1);
        expect(gateway.activeConnectionsCount).toBe(0);

        expect(mockEngine.unsubscribeProjectCallCount).toBe(1);
        expect(conn.coordinator.isStopped).toBe(true);
        expect(conn.heartbeat.isStopped).toBe(true);
        expect(conn.heartbeat.hasActiveHeartbeatTimer).toBe(false);
        expect(conn.sessionRevalidator.isStopped).toBe(true);
        expect(unregisterSpy).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("handles repeated failure, drain, and close callbacks idempotently without duplicate teardown", async () => {
      const mockEngine = new MockDeliveryEngine();
      const mockAuth = {
        api: {
          getSession: vi.fn().mockResolvedValue({
            user: { id: "user-1" },
            session: { id: "sess-1" },
          }),
        },
      };

      const gateway = new WebSocketGateway({
        auth: mockAuth,
        deliveryEngine: mockEngine,
        allowedOrigins: "http://localhost:3000",
        resolveWorkspaceId: async () => "ws-1",
        limits: {
          heartbeat: { intervalMs: 60_000, timeoutMs: 60_000 },
          sessionRevalidationIntervalMs: 60_000,
        },
      });

      const fakeWs = new MockWebSocketClient();
      vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
        (_req: any, _socket: any, _head: any, cb: any) => {
          cb(fakeWs);
        }
      );

      const socket = new MockNodeSocket();
      const req: Partial<http.IncomingMessage> = {
        method: "GET",
        url: "/api/ws",
        headers: {
          upgrade: "websocket",
          origin: "http://localhost:3000",
        },
      };

      await gateway.handleUpgrade(
        req as http.IncomingMessage,
        socket as any,
        Buffer.alloc(0)
      );

      const conn = gateway.registry.getAll()[0]!;
      const unregisterSpy = vi.spyOn(gateway.registry, "unregister");
      const coordinatorTeardownSpy = vi.spyOn(conn.coordinator, "teardown");
      const heartbeatStopSpy = vi.spyOn(conn.heartbeat, "stop");
      const sessionStopSpy = vi.spyOn(conn.sessionRevalidator, "stop");
      await conn.coordinator.subscribe({
        action: "subscribe",
        projectId: VALID_PROJECT_ID,
      });

      // Trigger failure via writer.fail (invokes onWriterFailure -> lifecycle.terminateAbrupt)
      conn.writer.fail(new Error("Transport write error 1"));
      const teardownCallsAfterFailure = coordinatorTeardownSpy.mock.calls.length;
      const heartbeatCallsAfterFailure = heartbeatStopSpy.mock.calls.length;
      const sessionCallsAfterFailure = sessionStopSpy.mock.calls.length;

      // Replay duplicate fail, drain, abrupt termination, and socket close/error signals
      conn.writer.fail(new Error("Transport write error 2"));
      conn.lifecycle.handleWriterDrained();
      conn.lifecycle.terminateAbrupt(new Error("Duplicate abrupt terminate"));
      fakeWs.emit("error", new Error("Late socket error"));
      fakeWs.emit("close", 1006, Buffer.from("Late close"));

      expect(coordinatorTeardownSpy).toHaveBeenCalledTimes(
        teardownCallsAfterFailure
      );
      expect(heartbeatStopSpy).toHaveBeenCalledTimes(
        heartbeatCallsAfterFailure
      );
      expect(sessionStopSpy).toHaveBeenCalledTimes(sessionCallsAfterFailure);
      expect(mockEngine.unsubscribeProjectCallCount).toBe(1);
      expect(conn.coordinator.isStopped).toBe(true);
      expect(conn.heartbeat.isStopped).toBe(true);
      expect(conn.sessionRevalidator.isStopped).toBe(true);
      expect(unregisterSpy).toHaveBeenCalledTimes(1);

      expect(fakeWs.terminateCallCount).toBe(1);
      expect(fakeWs.closeCallCount).toBe(0);
      expect(gateway.activeConnectionsCount).toBe(0);
      expect(conn.writer.queueLength).toBe(0);
      expect(conn.writer.connectionPendingBytes).toBe(0);
      expect(conn.writer.aggregateTracker.currentBytes).toBe(0);
      expect(conn.lifecycle.isCleanupCompleted()).toBe(true);
    });

    it("preserves writer queue bounds and aggregate accounting integrity across overflow and shutdown", async () => {
      vi.useFakeTimers();
      try {
        const mockEngine = new MockDeliveryEngine();
        const mockAuth = {
          api: {
            getSession: vi.fn().mockResolvedValue({
              user: { id: "user-1" },
              session: { id: "sess-1" },
            }),
          },
        };

        const gateway = new WebSocketGateway({
          auth: mockAuth,
          deliveryEngine: mockEngine,
          allowedOrigins: "http://localhost:3000",
          limits: {
            writer: { maxConnectionOperations: 2 },
            lifecycle: {
              drainTimeoutMs: 5_000,
              closeHandshakeTimeoutMs: 1_000,
            },
            heartbeat: { intervalMs: 60_000, timeoutMs: 60_000 },
            sessionRevalidationIntervalMs: 60_000,
            shutdownTimeoutMs: 5_000,
          },
        });

        const fakeWs = new MockWebSocketClient();
        const pendingCallbacks: Array<(err?: Error) => void> = [];
        fakeWs.send = (data: string, cb?: (err?: Error) => void) => {
          fakeWs.sentFrames.push(data);
          if (cb) pendingCallbacks.push(cb);
        };

        vi.spyOn(gateway.wss, "handleUpgrade").mockImplementation(
          (_req: any, _socket: any, _head: any, cb: any) => {
            cb(fakeWs);
          }
        );

        const socket = new MockNodeSocket();
        const req: Partial<http.IncomingMessage> = {
          method: "GET",
          url: "/api/ws",
          headers: {
            upgrade: "websocket",
            origin: "http://localhost:3000",
          },
        };

        await gateway.handleUpgrade(
          req as http.IncomingMessage,
          socket as any,
          Buffer.alloc(0)
        );

        const conn = gateway.registry.getAll()[0]!;

        // Fill capacity (1 in-flight + 1 queued = 2)
        const p1 = conn.writer.enqueue({ type: "pong", timestamp: 1 });
        const p2 = conn.writer.enqueue({ type: "pong", timestamp: 2 });
        expect(conn.writer.operationCount).toBe(2);

        // 3rd operation must reject with BackpressureError without failing writer or corrupting accounting
        await expect(
          conn.writer.enqueue({ type: "pong", timestamp: 3 })
        ).rejects.toThrow(BackpressureError);
        expect(conn.writer.isFailed).toBe(false);
        expect(conn.lifecycle.isOpen).toBe(true);
        expect(conn.writer.operationCount).toBe(2);

        // Initiate shutdown and drain both admitted writes
        const shutdownPromise = gateway.shutdown();
        pendingCallbacks[0]!();
        await p1;
        pendingCallbacks[1]!();
        await p2;

        expect(fakeWs.closeCallCount).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await shutdownPromise;

        expect(conn.writer.connectionPendingBytes).toBe(0);
        expect(conn.writer.aggregateTracker.currentBytes).toBe(0);
        expect(conn.lifecycle.isCleanupCompleted()).toBe(true);
        expect(gateway.activeConnectionsCount).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
