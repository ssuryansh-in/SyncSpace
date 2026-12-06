/**
 * Strict RFC 6454 / WHATWG URL Origin parser and validator re-exports,
 * plus Node.js header normalization for WebSocket upgrades.
 */

export {
  type OriginValidationResult,
  normalizeSingleOrigin,
  parseAllowedOrigins,
  validateOrigin,
} from "../utils/origin.js";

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
