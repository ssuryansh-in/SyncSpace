/**
 * Strict RFC 6454 / WHATWG URL Origin parser and validator.
 * Enforces exact origin matching without wildcard, prefix, or substring vulnerabilities.
 */

export interface OriginValidationResult {
  readonly valid: boolean;
  readonly reason?: string | undefined;
  readonly normalizedOrigin?: string | undefined;
}

/**
 * Validates a single origin string to ensure it contains only scheme://host[:port],
 * with no path, query, hash, credentials, or invalid scheme.
 * Throws an descriptive Error if the origin entry is malformed or invalid.
 */
export function normalizeSingleOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null") {
    throw new Error(`Invalid origin in allowlist: "${raw}"`);
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Malformed origin in allowlist: "${raw}"`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      `Invalid protocol in allowlist origin: "${raw}" (only http: and https: allowed)`
    );
  }

  if (url.username || url.password) {
    throw new Error(`Credentials not permitted in allowlist origin: "${raw}"`);
  }

  if (url.pathname !== "/" && url.pathname !== "") {
    throw new Error(`Path not permitted in allowlist origin: "${raw}"`);
  }

  if (url.search || url.hash) {
    throw new Error(
      `Query string or fragment not permitted in allowlist origin: "${raw}"`
    );
  }

  return url.origin.toLowerCase();
}

/**
 * Parses a comma-separated string, array, or Set of allowed origins into a normalized Set<string>.
 * Fails safely by throwing an Error if any configured origin is malformed.
 */
export function parseAllowedOrigins(
  config?: Set<string> | string[] | string | undefined
): Set<string> {
  const allowed = new Set<string>();

  if (!config) {
    // Default development origin
    allowed.add("http://localhost:3000");
    return allowed;
  }

  const entries: string[] =
    config instanceof Set
      ? Array.from(config)
      : Array.isArray(config)
        ? config
        : config.split(",").map((s) => s.trim()).filter(Boolean);

  if (entries.length === 0) {
    allowed.add("http://localhost:3000");
    return allowed;
  }

  for (const entry of entries) {
    const normalized = normalizeSingleOrigin(entry);
    allowed.add(normalized);
  }

  return allowed;
}

/**
 * Validates an incoming HTTP Origin request header against a Set of normalized allowed origins.
 * Enforces strict RFC 6454 origin checks.
 */
export function validateOrigin(
  originHeader: string | string[] | undefined,
  allowedOrigins: Set<string>
): OriginValidationResult {
  if (originHeader === undefined || originHeader === "") {
    return { valid: false, reason: "Missing Origin header" };
  }

  if (Array.isArray(originHeader)) {
    return { valid: false, reason: "Multiple Origin headers not allowed" };
  }

  const trimmed = originHeader.trim();
  if (trimmed === "null") {
    return { valid: false, reason: "Null origin not allowed" };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { valid: false, reason: "Malformed origin URL" };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { valid: false, reason: "Invalid scheme in origin" };
  }

  if (url.username || url.password) {
    return { valid: false, reason: "Credentials not permitted in origin" };
  }

  if (url.pathname !== "/" && url.pathname !== "") {
    return { valid: false, reason: "Path not permitted in origin" };
  }

  if (url.search || url.hash) {
    return {
      valid: false,
      reason: "Query string or fragment not permitted in origin",
    };
  }

  const normalized = url.origin.toLowerCase();
  if (!allowedOrigins.has(normalized)) {
    return { valid: false, reason: "Origin not allowed" };
  }

  return { valid: true, normalizedOrigin: normalized };
}

/**
 * Converts Node.js incoming request headers to Web standard Headers.
 * Handles multiple Cookie headers safely by joining with "; " and appends multi-value headers.
 */
export function nodeHeadersToWebHeaders(
  nodeHeaders: NodeJS.Dict<string | string[]>
): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeHeaders)) {
    if (value === undefined) continue;
    if (key.toLowerCase() === "cookie") {
      const cookieStr = Array.isArray(value) ? value.join("; ") : value;
      headers.set("cookie", cookieStr);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}
