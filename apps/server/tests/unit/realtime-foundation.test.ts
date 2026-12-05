import { describe, expect, it } from "vitest";
import {
  ClientFrameSchema,
  ClientPingSchema,
  ClientSubscribeSchema,
  ClientUnsubscribeSchema,
  parseClientFrame,
  parseClientFrameJson,
  ServerFrameSchema,
  WireProjectEventSchema,
} from "../../src/realtime/schemas.js";
import {
  CloseCode,
  MAX_CLOSE_REASON_BYTES,
  serializeProjectEvent,
  truncateCloseReason,
  type ClientFrame,
  type WireProjectEvent,
} from "../../src/realtime/types.js";
import {
  RealtimeErrorCode,
  RealtimeProtocolError,
} from "../../src/realtime/errors.js";
import type { ProjectEvent } from "../../src/db/schema/index.js";

describe("Stage 0: Realtime Protocol Foundation", () => {
  const validProjectId = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
  const validActorId = "a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d";
  const validEntityId = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

  // ==========================================================================
  // TEST-PRC-04: Client Message Validation & Protocol Violations
  // ==========================================================================

  describe("TEST-PRC-04: Client Protocol Validation", () => {
    it("successfully parses valid client subscribe frame without fromSeq", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
      };
      const parsed = parseClientFrame(input);
      expect(parsed).toEqual(input);
      expect(parsed.action).toBe("subscribe");
      if (parsed.action === "subscribe") {
        expect(parsed.projectId).toBe(validProjectId);
        expect(parsed.fromSeq).toBeUndefined();
      }
    });

    it("successfully parses valid client subscribe frame with fromSeq", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
        fromSeq: 105,
      };
      const parsed = parseClientFrame(input);
      expect(parsed).toEqual(input);
      if (parsed.action === "subscribe") {
        expect(parsed.fromSeq).toBe(105);
      }
    });

    it("accepts fromSeq of 0 (nonnegative integer boundary)", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
        fromSeq: 0,
      };
      const parsed = parseClientFrame(input);
      if (parsed.action === "subscribe") {
        expect(parsed.fromSeq).toBe(0);
      }
    });

    it("accepts fromSeq equal to Number.MAX_SAFE_INTEGER (safe integer upper bound)", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
        fromSeq: Number.MAX_SAFE_INTEGER,
      };
      const parsed = parseClientFrame(input);
      if (parsed.action === "subscribe") {
        expect(parsed.fromSeq).toBe(Number.MAX_SAFE_INTEGER);
      }
    });

    it("successfully parses valid client unsubscribe frame", () => {
      const input = {
        action: "unsubscribe",
        projectId: validProjectId,
      };
      const parsed = parseClientFrame(input);
      expect(parsed).toEqual(input);
      expect(parsed.action).toBe("unsubscribe");
    });

    it("successfully parses valid client ping frame", () => {
      const input = {
        action: "ping",
        timestamp: 1732000000000,
      };
      const parsed = parseClientFrame(input);
      expect(parsed).toEqual(input);
      expect(parsed.action).toBe("ping");
    });

    it("successfully parses client ping frame without optional timestamp", () => {
      const input = { action: "ping" };
      const parsed = parseClientFrame(input);
      expect(parsed).toEqual(input);
    });

    it("rejects unknown action types with INVALID_FRAME", () => {
      const input = { action: "unknown_action", projectId: validProjectId };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
      try {
        parseClientFrame(input);
      } catch (err) {
        expect(err).toBeInstanceOf(RealtimeProtocolError);
        const protocolErr = err as RealtimeProtocolError;
        expect(protocolErr.code).toBe(RealtimeErrorCode.INVALID_FRAME);
      }
    });

    it("strictly rejects unknown extra fields on subscribe frame", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
        extraField: "malicious_payload",
      };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
    });

    it("strictly rejects unknown extra fields on unsubscribe frame", () => {
      const input = {
        action: "unsubscribe",
        projectId: validProjectId,
        unexpected: 123,
      };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
    });

    it("strictly rejects unknown extra fields on ping frame", () => {
      const input = {
        action: "ping",
        rogue: true,
      };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
    });

    it("rejects non-UUID project IDs", () => {
      const input = {
        action: "subscribe",
        projectId: "invalid-uuid-string",
      };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
    });

    it("rejects negative fromSeq sequence numbers", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
        fromSeq: -1,
      };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
    });

    it("rejects non-integer fromSeq numbers", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
        fromSeq: 12.34,
      };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
    });

    it("rejects string coercion for fromSeq", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
        fromSeq: "100",
      };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
    });

    it("rejects fromSeq exceeding Number.MAX_SAFE_INTEGER", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
        fromSeq: Number.MAX_SAFE_INTEGER + 1000,
      };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
    });

    it("rejects unsafe integer values outside safe range (e.g. 1e25)", () => {
      const input = {
        action: "subscribe",
        projectId: validProjectId,
        fromSeq: 1e25,
      };
      expect(() => parseClientFrame(input)).toThrow(RealtimeProtocolError);
    });

    it("rejects non-JSON text with MALFORMED_JSON error", () => {
      const invalidJson = "{ action: 'subscribe', unquoted: true ";
      expect(() => parseClientFrameJson(invalidJson)).toThrow(RealtimeProtocolError);
      try {
        parseClientFrameJson(invalidJson);
      } catch (err) {
        expect(err).toBeInstanceOf(RealtimeProtocolError);
        const protocolErr = err as RealtimeProtocolError;
        expect(protocolErr.code).toBe(RealtimeErrorCode.MALFORMED_JSON);
      }
    });

    it("parses valid JSON string with parseClientFrameJson", () => {
      const validJson = JSON.stringify({
        action: "subscribe",
        projectId: validProjectId,
        fromSeq: 50,
      });
      const parsed = parseClientFrameJson(validJson);
      expect(parsed.action).toBe("subscribe");
      if (parsed.action === "subscribe") {
        expect(parsed.projectId).toBe(validProjectId);
        expect(parsed.fromSeq).toBe(50);
      }
    });
  });

  // ==========================================================================
  // TEST-CLS-07: RFC 6455 Close Reason Truncation Helper
  // ==========================================================================

  describe("TEST-CLS-07: RFC 6455 Close Reason Truncation", () => {
    it("preserves close reason within 123 UTF-8 bytes unchanged", () => {
      const reason = "Normal closure requested by client";
      const truncated = truncateCloseReason(reason);
      expect(truncated).toBe(reason);
      expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(MAX_CLOSE_REASON_BYTES);
    });

    it("preserves exactly 123 ASCII characters unchanged", () => {
      const reason = "a".repeat(123);
      expect(Buffer.byteLength(reason, "utf8")).toBe(123);
      const truncated = truncateCloseReason(reason);
      expect(truncated).toBe(reason);
      expect(Buffer.byteLength(truncated, "utf8")).toBe(123);
    });

    it("truncates strings exceeding 123 bytes and appends '...'", () => {
      const longReason = "Session authorization verification timeout after multiple failed revalidation retries: ".repeat(3);
      expect(Buffer.byteLength(longReason, "utf8")).toBeGreaterThan(123);
      const truncated = truncateCloseReason(longReason);
      expect(truncated.endsWith("...")).toBe(true);
      expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(MAX_CLOSE_REASON_BYTES);
    });

    it("handles multi-byte UTF-8 characters safely without corrupting code points", () => {
      // 4-byte UTF-8 emoji
      const emojiString = "🚀".repeat(40); // 40 * 4 = 160 bytes
      expect(Buffer.byteLength(emojiString, "utf8")).toBe(160);

      const truncated = truncateCloseReason(emojiString);
      expect(truncated.endsWith("...")).toBe(true);
      expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(MAX_CLOSE_REASON_BYTES);
      // Valid UTF-8 string with no broken replacement characters
      expect(truncated.includes("\uFFFD")).toBe(false);
    });

    it("verifies defined CloseCode values match RFC 6455 and SyncSpace specifications", () => {
      expect(CloseCode.NORMAL_CLOSURE).toBe(1000);
      expect(CloseCode.GOING_AWAY).toBe(1001);
      expect(CloseCode.PROTOCOL_ERROR).toBe(1002);
      expect(CloseCode.POLICY_VIOLATION).toBe(1008);
      expect(CloseCode.MESSAGE_TOO_BIG).toBe(1009);
      expect(CloseCode.SESSION_REVOKED).toBe(4401);
      expect(CloseCode.AUTH_TIMEOUT).toBe(4403);
      expect(CloseCode.RATE_LIMITED).toBe(4429);
    });
  });

  // ==========================================================================
  // Canonical Wire Event Serialization & Schema Validation
  // ==========================================================================

  describe("Wire Event Serialization & Server Frames", () => {
    it("serializes ProjectEvent with Date object into WireProjectEvent with ISO-8601 string", () => {
      const now = new Date("2026-11-19T10:00:00.000Z");
      const dbEvent: ProjectEvent = {
        id: "d8e4b85c-9c71-4171-87a4-0b65d6c8b9d1",
        projectId: validProjectId,
        seq: 42,
        actorId: validActorId,
        eventType: "task.created",
        entityType: "task",
        entityId: validEntityId,
        payload: { title: "Complete Stage 0 Foundation" },
        createdAt: now,
      };

      const wireEvent: WireProjectEvent = serializeProjectEvent(dbEvent);
      expect(wireEvent.createdAt).toBe("2026-11-19T10:00:00.000Z");
      expect(wireEvent.seq).toBe(42);
      expect(wireEvent.eventType).toBe("task.created");

      // Verify schema acceptance
      const parseResult = WireProjectEventSchema.safeParse(wireEvent);
      expect(parseResult.success).toBe(true);
    });

    it("validates server frame envelopes (subscribed, unsubscribed, event, pong, error)", () => {
      // 1. Subscribed
      const subscribedFrame = {
        type: "subscribed",
        projectId: validProjectId,
        currentSeq: 105,
      };
      expect(ServerFrameSchema.safeParse(subscribedFrame).success).toBe(true);

      // 2. Unsubscribed
      const unsubscribedFrame = {
        type: "unsubscribed",
        projectId: validProjectId,
      };
      expect(ServerFrameSchema.safeParse(unsubscribedFrame).success).toBe(true);

      // 3. Event
      const eventFrame = {
        type: "event",
        event: {
          id: "d8e4b85c-9c71-4171-87a4-0b65d6c8b9d1",
          projectId: validProjectId,
          seq: 1,
          actorId: validActorId,
          eventType: "project.created",
          entityType: "project",
          entityId: validProjectId,
          payload: { name: "Project Alpha" },
          createdAt: "2026-11-19T10:00:00.000Z",
        },
      };
      expect(ServerFrameSchema.safeParse(eventFrame).success).toBe(true);

      // 4. Pong
      const pongFrame = {
        type: "pong",
        timestamp: 1732000000000,
      };
      expect(ServerFrameSchema.safeParse(pongFrame).success).toBe(true);

      // 5. Error
      const errorFrame = {
        type: "error",
        code: "INVALID_FRAME",
        message: "Malformed client message frame",
        details: { reason: "Unknown action" },
      };
      expect(ServerFrameSchema.safeParse(errorFrame).success).toBe(true);
    });

    it("rejects server frame with unknown type", () => {
      const invalidFrame = {
        type: "unknown_server_type",
        projectId: validProjectId,
      };
      expect(ServerFrameSchema.safeParse(invalidFrame).success).toBe(false);
    });
  });
});
