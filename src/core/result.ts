/**
 * Tool result helpers with 400 KB output cap.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isToolError } from "./errors.js";

export const MAX_RESULT_BYTES = 400_000;

export function fitToCap(document: Record<string, unknown>, capBytes = MAX_RESULT_BYTES): Record<string, unknown> {
  const cuts: string[] = [];
  let size = Buffer.byteLength(JSON.stringify(document));
  if (size <= capBytes) return document;

  for (let pass = 0; pass < 14 && size > capBytes; pass += 1) {
    let target: { array: unknown[]; label: string } | undefined;
    const consider = (value: unknown, label: string): void => {
      if (Array.isArray(value) && value.length > 1 && (target === undefined || value.length > target.array.length)) {
        target = { array: value, label };
      }
    };
    for (const [key, value] of Object.entries(document)) {
      consider(value, key);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        for (const [innerKey, inner] of Object.entries(value as Record<string, unknown>)) {
          consider(inner, `${key}.${innerKey}`);
        }
      }
    }
    if (target === undefined) break;
    const chosen = target;
    const keep = Math.max(1, Math.floor(chosen.array.length / 2));
    chosen.array.length = keep;
    cuts.push(`${chosen.label} cut to ${keep}`);
    size = Buffer.byteLength(JSON.stringify(document));
  }

  if (cuts.length > 0) {
    const existing = Array.isArray(document.notes) ? (document.notes as unknown[]) : [];
    document.notes = [
      ...existing,
      `Result trimmed to stay under ${capBytes} bytes: ${cuts.join("; ")}. Narrow the UTC time window or lower maxResults.`,
    ];
    document.truncated = true;
  }
  return document;
}

export function ok(payload: Record<string, unknown>): CallToolResult {
  const document = fitToCap({ ok: true, ...payload }, MAX_RESULT_BYTES);
  return {
    content: [{ type: "text", text: JSON.stringify(document, null, 2) }],
    structuredContent: document,
  };
}

export function fail(error: unknown): CallToolResult {
  const toolError = isToolError(error) ? error : undefined;
  const payload = toolError
    ? toolError.toPayload()
    : { code: "UPSTREAM_ERROR" as const, message: (error as Error)?.message ?? String(error) };
  const document = { ok: false, error: payload };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(document, null, 2) }],
    structuredContent: document,
  };
}

export function handler<A>(fn: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (error) {
      return fail(error);
    }
  };
}
