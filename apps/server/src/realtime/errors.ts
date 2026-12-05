export const RealtimeErrorCode = {
  MALFORMED_JSON: "MALFORMED_JSON",
  INVALID_FRAME: "INVALID_FRAME",
  SUBSCRIPTION_CURSOR_CONFLICT: "SUBSCRIPTION_CURSOR_CONFLICT",
  SUBSCRIPTION_LIMIT_EXCEEDED: "SUBSCRIPTION_LIMIT_EXCEEDED",
  SUBSCRIPTION_BUFFER_OVERFLOW: "SUBSCRIPTION_BUFFER_OVERFLOW",
  FORBIDDEN: "FORBIDDEN",
  UNAUTHORIZED: "UNAUTHORIZED",
  BACKPRESSURE_LIMIT: "BACKPRESSURE_LIMIT",
  INTERNAL_ERROR: "INTERNAL_ERROR",
} as const;

export type RealtimeErrorCode = (typeof RealtimeErrorCode)[keyof typeof RealtimeErrorCode];

export class RealtimeProtocolError extends Error {
  public readonly code: RealtimeErrorCode;
  public readonly details?: unknown;

  constructor(code: RealtimeErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "RealtimeProtocolError";
    this.code = code;
    this.details = details;
  }
}

export class BackpressureError extends Error {
  constructor(message = "Outbound backpressure limit exceeded") {
    super(message);
    this.name = "BackpressureError";
  }
}

export class AccountingInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountingInvariantError";
  }
}
