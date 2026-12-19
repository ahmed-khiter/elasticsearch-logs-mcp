/**
 * Standardized error shapes for elasticsearch-logs-mcp.
 */

export type ErrorCode =
  | "CONFIG_MISSING"
  | "BAD_INPUT"
  | "AUTH_FAILED"
  | "NOT_FOUND"
  | "GUARD_REJECTED"
  | "VALIDATION_FAILED"
  | "UPSTREAM_ERROR"
  | "TIMEOUT";

export interface ToolErrorPayload {
  code: ErrorCode;
  message: string;
  hint?: string;
  httpStatus?: number;
  details?: unknown;
}

export class ToolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly options: { hint?: string; httpStatus?: number; details?: unknown } = {},
  ) {
    super(message);
    this.name = "ToolError";
  }

  toPayload(): ToolErrorPayload {
    return {
      code: this.code,
      message: this.message,
      ...(this.options.hint ? { hint: this.options.hint } : {}),
      ...(this.options.httpStatus !== undefined ? { httpStatus: this.options.httpStatus } : {}),
      ...(this.options.details !== undefined ? { details: this.options.details } : {}),
    };
  }
}

export function sanitizeUpstreamMessage(raw: string, maxLength = 500): string {
  const withoutTags = raw.replace(/<[^>]*>/g, " ");
  const collapsed = withoutTags.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "Elasticsearch returned an empty error body.";
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed;
}

export function errorForStatus(status: number, body: unknown, what: string): ToolError {
  let detail: string | undefined;
  if (typeof body === "object" && body !== null) {
    const rec = body as Record<string, unknown>;
    if (typeof rec.error === "object" && rec.error !== null) {
      const errObj = rec.error as Record<string, unknown>;
      const reason = typeof errObj.reason === "string" ? errObj.reason : undefined;
      const type = typeof errObj.type === "string" ? errObj.type : undefined;
      detail = type && reason ? `${type}: ${reason}` : reason ?? type;
    } else if (typeof rec.error === "string") {
      detail = rec.error;
    } else if (typeof rec.message === "string") {
      detail = rec.message;
    }
  }
  const message = sanitizeUpstreamMessage(detail ?? (typeof body === "string" ? body : JSON.stringify(body ?? "")));

  if (status === 401 || status === 403) {
    return new ToolError("AUTH_FAILED", `Elasticsearch refused credentials while ${what} (HTTP ${status}): ${message}`, {
      hint: "Verify ELASTICSEARCH_AUTH and credentials (API key, bearer token, or username/password) and index read permissions.",
      httpStatus: status,
    });
  }
  if (status === 404) {
    return new ToolError("NOT_FOUND", `Elasticsearch target not found while ${what} (HTTP 404): ${message}`, {
      hint: "Check ELASTICSEARCH_TARGETS against actual indices, aliases, or data streams.",
      httpStatus: status,
    });
  }
  if (status === 400 || status === 422) {
    return new ToolError("VALIDATION_FAILED", `Elasticsearch rejected the query while ${what} (HTTP ${status}): ${message}`, {
      hint: "Inspect field mappings with elasticsearch_get_mapping and check your ES_FIELD_* mappings.",
      httpStatus: status,
    });
  }
  return new ToolError("UPSTREAM_ERROR", `Elasticsearch returned HTTP ${status} while ${what}: ${message}`, {
    hint: "Verify ELASTICSEARCH_BASE_URL is reachable and the cluster is healthy.",
    httpStatus: status,
  });
}

export function isToolError(value: unknown): value is ToolError {
  return value instanceof ToolError;
}
