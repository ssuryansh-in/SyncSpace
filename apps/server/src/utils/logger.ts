export type LogLevel = "info" | "warn" | "error";

export interface StructuredLogEntry {
  timestamp: string;
  level: LogLevel;
  message?: string | undefined;
  event?: string | undefined;
  requestId?: string | null | undefined;
  operation?: string | undefined;
  method?: string | undefined;
  path?: string | undefined;
  status?: number | undefined;
  durationMs?: number | undefined;
  actorId?: string | null | undefined;
  projectId?: string | null | undefined;
  outcome?: "success" | "error" | string | undefined;
  errorCode?: string | null | undefined;
  [key: string]: unknown;
}

export interface LoggerOptions {
  sink?: ((line: string, level: LogLevel) => void) | undefined;
  enabled?: boolean | undefined;
  env?: string | undefined;
}

export interface Logger {
  info(fields: Record<string, unknown>): void;
  warn(fields: Record<string, unknown>): void;
  error(fields: Record<string, unknown>): void;
}

const REDACTED_VALUE = "[REDACTED]";
const CIRCULAR_VALUE = "[Circular]";
const TRUNCATED_VALUE = "[Truncated]";
const MAX_REDACT_DEPTH = 8;

const SENSITIVE_KEY_NAMES = new Set([
  "cookie",
  "setcookie",
  "authorization",
  "password",
  "passwd",
  "secret",
  "token",
  "sessiontoken",
  "apikey",
  "resendapikey",
  "betterauthsecret",
  "databaseurl",
  "testdatabaseurl",
  "commentbody",
]);

function normalizeKeyName(key: string): string {
  return key.replace(/[-_]/g, "").toLowerCase();
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_NAMES.has(normalizeKeyName(key));
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function redactStringValue(input: string): string {
  return input
    .replace(
      /postgres(?:ql)?:\/\/[^/\s:@]+:[^\s@]*@/gi,
      "postgres://[REDACTED]@"
    )
    .replace(/\bBearer\s+[^\s,"';]+/gi, "Bearer [REDACTED]");
}

function redactValueInternal(
  value: unknown,
  seen: WeakSet<object>,
  depth: number
): unknown {
  if (typeof value === "string") {
    return redactStringValue(value);
  }

  if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value !== "object") {
    return undefined;
  }

  if (seen.has(value)) {
    return CIRCULAR_VALUE;
  }

  if (depth >= MAX_REDACT_DEPTH) {
    return TRUNCATED_VALUE;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  }

  if (value instanceof URL) {
    return redactStringValue(value.toString());
  }

  if (value instanceof Error) {
    return {
      name: value.name || "Error",
      message: redactStringValue(value.message),
    };
  }

  if (Array.isArray(value)) {
    seen.add(value);
    const sanitized = value.map((item) =>
      redactValueInternal(item, seen, depth + 1)
    );
    seen.delete(value);
    return sanitized;
  }

  if (isPlainObject(value)) {
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (isSensitiveKey(key)) {
        out[key] = REDACTED_VALUE;
      } else {
        out[key] = redactValueInternal(entryValue, seen, depth + 1);
      }
    }
    seen.delete(value);
    return out;
  }

  return redactStringValue(Object.prototype.toString.call(value));
}

/**
 * Recursively redacts sensitive keys, credential URLs, Bearer tokens, and cycles
 * before structured logs are serialized.
 */
export function redactSensitive<T>(value: T): T {
  return redactValueInternal(value, new WeakSet<object>(), 0) as T;
}

function defaultLogSink(line: string, level: LogLevel): void {
  if (level === "error") {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

/**
 * Creates a zero-dependency structured JSON logger with automatic redaction.
 * Disabled by default when env === "test" unless a custom sink or explicit enabled flag is provided.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const effectiveEnv = options.env ?? process.env["NODE_ENV"];
  const hasCustomSink = typeof options.sink === "function";
  const sink = options.sink ?? defaultLogSink;
  const enabled =
    options.enabled !== undefined
      ? options.enabled
      : !(effectiveEnv === "test" && !hasCustomSink);

  const emit = (level: LogLevel, fields: Record<string, unknown>): void => {
    if (!enabled) {
      return;
    }

    const timestamp =
      typeof fields["timestamp"] === "string"
        ? fields["timestamp"]
        : new Date().toISOString();

    const entry: StructuredLogEntry = {
      ...fields,
      timestamp,
      level,
    };

    const sanitized = redactSensitive(entry);
    sink(JSON.stringify(sanitized), level);
  };

  return {
    info(fields: Record<string, unknown>): void {
      emit("info", fields);
    },
    warn(fields: Record<string, unknown>): void {
      emit("warn", fields);
    },
    error(fields: Record<string, unknown>): void {
      emit("error", fields);
    },
  };
}
