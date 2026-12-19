/**
 * Secret/credential redaction and bounded UTC time window validation for log excerpts.
 */

import { ToolError } from "./errors.js";

const MAX_EXCERPT_CHARS = 2_000;

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const AUTH_SCHEME_RE = /\b(Bearer|ApiKey|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JSON_SECRET_RE =
  /("(?:password|passwd|pwd|secret|client_?secret|api_?key|access_?token|refresh_?token|id_?token|authorization|private_?key)"\s*:\s*")([^"]*)(")/gi;
const KV_SECRET_RE =
  /(\b(?:password|passwd|pwd|secret|client_?secret|api_?key|access_?token|refresh_?token|token)\s*=\s*)([^\s;,&"'`]+)/gi;

export function redactText(input: string, maxChars = MAX_EXCERPT_CHARS): string {
  let out = input
    .replace(PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(JWT_RE, "[REDACTED_JWT]")
    .replace(AUTH_SCHEME_RE, "$1 [REDACTED_TOKEN]")
    .replace(JSON_SECRET_RE, "$1[REDACTED]$3")
    .replace(KV_SECRET_RE, "$1[REDACTED]");

  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars)}… [truncated ${out.length - maxChars} chars]`;
  }
  return out;
}

const SENSITIVE_KEY_RE = /(^|[._-])(password|passwd|pwd|secret|client_?secret|api_?key|access_?token|refresh_?token|id_?token|authorization|cookie|set-cookie|private_?key)($|[._-])/i;

export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[MAX_DEPTH]";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k) && v !== null && v !== undefined && v !== "") {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export interface BoundedUtcWindow {
  startUtc: string;
  endUtc: string;
  durationHours: number;
}

function parseUtcDate(raw: string, label: string): Date {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new ToolError("BAD_INPUT", `Invalid ISO-8601 UTC timestamp for ${label}: "${raw}".`, {
      hint: "Use ISO-8601 format such as '2026-05-01T00:00:00Z'.",
    });
  }
  return parsed;
}

/**
 * Resolve and enforce a bounded UTC time window (`end - start <= maxWindowHours`).
 */
export function resolveBoundedWindow(
  windowStartUtc: string | undefined,
  windowEndUtc: string | undefined,
  maxWindowHours: number,
  nowMs: number = Date.now(),
): BoundedUtcWindow {
  const maxMs = maxWindowHours * 3_600_000;
  const defaultSpanMs = Math.min(24 * 3_600_000, maxMs);

  let start: Date;
  let end: Date;

  if (windowStartUtc && windowEndUtc) {
    start = parseUtcDate(windowStartUtc, "windowStartUtc");
    end = parseUtcDate(windowEndUtc, "windowEndUtc");
  } else if (windowStartUtc && !windowEndUtc) {
    start = parseUtcDate(windowStartUtc, "windowStartUtc");
    end = new Date(nowMs);
  } else if (!windowStartUtc && windowEndUtc) {
    end = parseUtcDate(windowEndUtc, "windowEndUtc");
    start = new Date(end.getTime() - defaultSpanMs);
  } else {
    end = new Date(nowMs);
    start = new Date(nowMs - defaultSpanMs);
  }

  const diffMs = end.getTime() - start.getTime();
  if (diffMs < 0) {
    throw new ToolError("BAD_INPUT", `windowStartUtc (${start.toISOString()}) must be before windowEndUtc (${end.toISOString()}).`);
  }
  if (diffMs > maxMs) {
    const requestedHours = Math.round((diffMs / 3_600_000) * 100) / 100;
    throw new ToolError(
      "GUARD_REJECTED",
      `Requested time window (${requestedHours}h) exceeds ELASTICSEARCH_MAX_WINDOW_HOURS (${maxWindowHours}h).`,
      {
        hint: `Narrow windowStartUtc..windowEndUtc to at most ${maxWindowHours} hours.`,
      },
    );
  }

  return {
    startUtc: start.toISOString(),
    endUtc: end.toISOString(),
    durationHours: Math.round((diffMs / 3_600_000) * 100) / 100,
  };
}
