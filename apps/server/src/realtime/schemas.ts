import { z } from "zod";
import { RealtimeErrorCode, RealtimeProtocolError } from "./errors.js";
import type { ClientFrame } from "./types.js";

// ============================================================================
// Client Message Schemas (Strict: Unknown fields rejected)
// ============================================================================

export const ClientSubscribeSchema = z
  .object({
    action: z.literal("subscribe"),
    projectId: z.string().uuid({ message: "Invalid project ID: must be a valid UUID" }),
    fromSeq: z
      .number({ invalid_type_error: "fromSeq must be a number" })
      .int({ message: "fromSeq must be an integer" })
      .nonnegative({ message: "fromSeq must be a nonnegative integer" })
      .lte(Number.MAX_SAFE_INTEGER, { message: "fromSeq must be a safe integer" })
      .optional(),
  })
  .strict();

export const ClientUnsubscribeSchema = z
  .object({
    action: z.literal("unsubscribe"),
    projectId: z.string().uuid({ message: "Invalid project ID: must be a valid UUID" }),
  })
  .strict();

export const ClientPingSchema = z
  .object({
    action: z.literal("ping"),
    timestamp: z
      .number({ invalid_type_error: "timestamp must be a number" })
      .int({ message: "timestamp must be an integer" })
      .positive({ message: "timestamp must be positive" })
      .optional(),
  })
  .strict();

export const ClientFrameSchema = z.discriminatedUnion("action", [
  ClientSubscribeSchema,
  ClientUnsubscribeSchema,
  ClientPingSchema,
]);

// ============================================================================
// Server Message Schemas (Strict)
// ============================================================================

export const WireProjectEventSchema = z
  .object({
    id: z.string().uuid(),
    projectId: z.string().uuid(),
    seq: z.number().int().nonnegative(),
    actorId: z.string().uuid(),
    eventType: z.string().min(1),
    entityType: z.string().min(1),
    entityId: z.string().uuid(),
    payload: z.record(z.unknown()),
    createdAt: z.string().datetime({ message: "createdAt must be an ISO-8601 datetime string" }),
  })
  .strict();

export const ServerSubscribedSchema = z
  .object({
    type: z.literal("subscribed"),
    projectId: z.string().uuid(),
    currentSeq: z.number().int().nonnegative(),
  })
  .strict();

export const ServerUnsubscribedSchema = z
  .object({
    type: z.literal("unsubscribed"),
    projectId: z.string().uuid(),
  })
  .strict();

export const ServerEventSchema = z
  .object({
    type: z.literal("event"),
    event: WireProjectEventSchema,
  })
  .strict();

export const ServerPongSchema = z
  .object({
    type: z.literal("pong"),
    timestamp: z.number().int().positive(),
  })
  .strict();

export const ServerErrorSchema = z
  .object({
    type: z.literal("error"),
    code: z.string().min(1),
    message: z.string().min(1),
    details: z.record(z.unknown()).optional(),
  })
  .strict();

export const ServerFrameSchema = z.discriminatedUnion("type", [
  ServerSubscribedSchema,
  ServerUnsubscribedSchema,
  ServerEventSchema,
  ServerPongSchema,
  ServerErrorSchema,
]);

// ============================================================================
// Parsing Helpers
// ============================================================================

/**
 * Validates and parses an arbitrary input into a strict ClientFrame.
 * Throws RealtimeProtocolError with INVALID_FRAME if schema validation fails.
 */
export function parseClientFrame(raw: unknown): ClientFrame {
  const result = ClientFrameSchema.safeParse(raw);
  if (!result.success) {
    throw new RealtimeProtocolError(
      RealtimeErrorCode.INVALID_FRAME,
      "Invalid client message frame",
      result.error.flatten()
    );
  }
  return result.data;
}

/**
 * Parses raw incoming text into JSON and validates it against ClientFrameSchema.
 * Throws RealtimeProtocolError with MALFORMED_JSON if JSON.parse fails,
 * or INVALID_FRAME if schema validation fails.
 */
export function parseClientFrameJson(rawJson: string): ClientFrame {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new RealtimeProtocolError(
      RealtimeErrorCode.MALFORMED_JSON,
      "Malformed JSON payload",
      { raw: rawJson.length > 120 ? rawJson.slice(0, 117) + "..." : rawJson }
    );
  }
  return parseClientFrame(parsed);
}
