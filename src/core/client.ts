/**
 * Strictly read-only native-fetch Elasticsearch client.
 *
 * Only ever invokes `POST /<target>/_search` and `GET /<target>/_mapping`
 * against targets explicitly listed in ELASTICSEARCH_TARGETS.
 */

import type { ElasticsearchConfig } from "./config.js";
import { clampMaxResults } from "./config.js";
import { ToolError, errorForStatus, sanitizeUpstreamMessage } from "./errors.js";
import { redactText, redactValue, resolveBoundedWindow } from "./redact.js";

export type FetchFn = typeof fetch;

function getDotted(obj: Record<string, unknown>, path: string): unknown {
  if (path in obj) return obj[path];
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Flatten an Elasticsearch mapping properties tree into `{ field, type }[]`.
 */
export function flattenMappingProperties(
  properties: Record<string, unknown>,
  prefix = "",
  out: Array<{ field: string; type: string }> = [],
): Array<{ field: string; type: string }> {
  for (const [key, rawDef] of Object.entries(properties)) {
    if (rawDef === null || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
    const def = rawDef as Record<string, unknown>;
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (typeof def.type === "string") {
      out.push({ field: fullPath, type: def.type });
    }
    if (def.fields && typeof def.fields === "object" && !Array.isArray(def.fields)) {
      flattenMappingProperties(def.fields as Record<string, unknown>, fullPath, out);
    }
    if (def.properties && typeof def.properties === "object" && !Array.isArray(def.properties)) {
      flattenMappingProperties(def.properties as Record<string, unknown>, fullPath, out);
    }
  }
  return out;
}

export class ElasticsearchLogsClient {
  private readonly fetchFn: FetchFn;

  constructor(
    readonly config: ElasticsearchConfig,
    fetchFn: FetchFn = fetch,
  ) {
    this.fetchFn = fetchFn;
  }

  resolveTargets(requestedTarget?: string): string[] {
    if (!requestedTarget || requestedTarget.trim().length === 0) {
      return [...this.config.targets];
    }
    const clean = requestedTarget.trim();
    const matched = this.config.targets.find((t) => t === clean);
    if (!matched) {
      throw new ToolError("GUARD_REJECTED", `Target "${clean}" is not in ELASTICSEARCH_TARGETS allowlist.`, {
        hint: `Allowed targets: ${this.config.targets.join(", ")}.`,
      });
    }
    return [matched];
  }

  private buildAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    const auth = this.config.auth;
    if (auth.mode === "apikey" && auth.apiKey) {
      headers.Authorization = `ApiKey ${auth.apiKey}`;
    } else if (auth.mode === "bearer" && auth.bearerToken) {
      headers.Authorization = `Bearer ${auth.bearerToken}`;
    } else if (auth.mode === "basic" && auth.username && auth.password) {
      const encoded = Buffer.from(`${auth.username}:${auth.password}`, "utf8").toString("base64");
      headers.Authorization = `Basic ${encoded}`;
    }
    return headers;
  }

  private async requestJson(
    method: "GET" | "POST",
    path: string,
    what: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const url = `${this.config.baseUrl}${path}`;
    const headers = this.buildAuthHeaders();
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (error) {
      const name = (error as Error)?.name ?? "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ToolError("TIMEOUT", `Elasticsearch timed out after ${this.config.timeoutMs} ms while ${what}.`, {
          hint: "Narrow the time window or filters, or increase ELASTICSEARCH_TIMEOUT_MS.",
        });
      }
      throw new ToolError(
        "UPSTREAM_ERROR",
        `Network error reaching Elasticsearch while ${what}: ${sanitizeUpstreamMessage((error as Error)?.message ?? String(error))}`,
        { hint: "Verify ELASTICSEARCH_BASE_URL is reachable." },
      );
    }

    const rawText = await response.text();
    let parsed: unknown;
    try {
      parsed = rawText.length > 0 ? JSON.parse(rawText) : {};
    } catch {
      if (!response.ok) throw errorForStatus(response.status, rawText, what);
      throw new ToolError("UPSTREAM_ERROR", `Elasticsearch returned non-JSON response while ${what}: ${sanitizeUpstreamMessage(rawText)}`, {
        httpStatus: response.status,
      });
    }

    if (!response.ok) {
      throw errorForStatus(response.status, parsed, what);
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new ToolError("UPSTREAM_ERROR", `Elasticsearch returned an unexpected JSON shape while ${what}.`);
    }
    return parsed as Record<string, unknown>;
  }

  private formatLogHit(hit: Record<string, unknown>): Record<string, unknown> {
    const f = this.config.fields;
    const src = (hit._source && typeof hit._source === "object" && !Array.isArray(hit._source)
      ? hit._source
      : {}) as Record<string, unknown>;

    const rawMsg = getDotted(src, f.message);
    const rawExc = getDotted(src, f.exception);

    return {
      index: hit._index ?? null,
      id: hit._id ?? null,
      timestamp: getDotted(src, f.timestamp) ?? null,
      service: getDotted(src, f.service) ?? null,
      level: getDotted(src, f.level) ?? null,
      businessKey: getDotted(src, f.businessKey) ?? null,
      correlationId: getDotted(src, f.correlationId) ?? null,
      ...(rawExc !== undefined ? { exception: redactValue(rawExc) } : {}),
      message: typeof rawMsg === "string" ? redactText(rawMsg) : redactValue(rawMsg ?? null),
    };
  }

  async getServerInfo(): Promise<Record<string, unknown>> {
    const firstTarget = this.config.targets[0]!;
    const encodedTarget = encodeURIComponent(firstTarget);
    const data = await this.requestJson("POST", `/${encodedTarget}/_search`, `probing target "${firstTarget}"`, {
      size: 0,
      track_total_hits: false,
    });
    const shards = data._shards as Record<string, unknown> | undefined;
    return {
      reachable: true,
      baseUrl: this.config.baseUrl,
      authMode: this.config.auth.mode,
      probedTarget: firstTarget,
      tookMs: data.took ?? null,
      shards: shards ?? null,
      targets: this.config.targets,
      maxResultsDefault: this.config.maxResults,
      hardMaxResults: this.config.hardMaxResults,
      maxWindowHours: this.config.maxWindowHours,
      fieldMappings: this.config.fields,
    };
  }

  listTargets(): Record<string, unknown> {
    return {
      baseUrl: this.config.baseUrl,
      targets: this.config.targets,
      maxResultsDefault: this.config.maxResults,
      hardMaxResults: this.config.hardMaxResults,
      maxWindowHours: this.config.maxWindowHours,
      fieldMappings: this.config.fields,
    };
  }

  async getMapping(options: { target?: string; fieldContains?: string }): Promise<Record<string, unknown>> {
    const [target] = this.resolveTargets(options.target ?? this.config.targets[0]);
    const encodedTarget = encodeURIComponent(target!);
    const data = await this.requestJson("GET", `/${encodedTarget}/_mapping`, `reading mapping for "${target}"`);

    const fieldMap = new Map<string, Set<string>>();
    const indices: string[] = [];

    for (const [indexName, indexBody] of Object.entries(data)) {
      indices.push(indexName);
      if (indexBody && typeof indexBody === "object" && !Array.isArray(indexBody)) {
        const mappings = (indexBody as Record<string, unknown>).mappings as Record<string, unknown> | undefined;
        const props = mappings?.properties as Record<string, unknown> | undefined;
        if (props && typeof props === "object") {
          for (const entry of flattenMappingProperties(props)) {
            let types = fieldMap.get(entry.field);
            if (!types) {
              types = new Set<string>();
              fieldMap.set(entry.field, types);
            }
            types.add(entry.type);
          }
        }
      }
    }

    const filterLower = options.fieldContains?.trim().toLowerCase();
    const fields = [...fieldMap.entries()]
      .filter(([field]) => !filterLower || field.toLowerCase().includes(filterLower))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([field, types]) => ({ field, types: [...types].sort() }));

    return {
      target,
      matchedIndices: indices.sort(),
      fieldCount: fields.length,
      fields,
    };
  }

  async searchLogs(
    options: {
      businessKey?: string;
      queryText?: string;
      service?: string;
      level?: string;
      target?: string;
      windowStartUtc?: string;
      windowEndUtc?: string;
      maxResults?: number;
      sortOrder?: "asc" | "desc";
    },
    nowMs?: number,
  ): Promise<Record<string, unknown>> {
    const targets = this.resolveTargets(options.target);
    const window = resolveBoundedWindow(options.windowStartUtc, options.windowEndUtc, this.config.maxWindowHours, nowMs);
    const size = clampMaxResults(this.config, options.maxResults);
    const f = this.config.fields;

    const filter: Record<string, unknown>[] = [
      {
        range: {
          [f.timestamp]: {
            gte: window.startUtc,
            lte: window.endUtc,
          },
        },
      },
    ];
    const must: Record<string, unknown>[] = [];

    if (options.businessKey) {
      filter.push({
        bool: {
          should: [{ term: { [`${f.businessKey}.keyword`]: options.businessKey } }, { term: { [f.businessKey]: options.businessKey } }],
          minimum_should_match: 1,
        },
      });
    }
    if (options.service) {
      filter.push({
        bool: {
          should: [{ term: { [`${f.service}.keyword`]: options.service } }, { term: { [f.service]: options.service } }],
          minimum_should_match: 1,
        },
      });
    }
    if (options.level) {
      const lvl = options.level.trim();
      filter.push({
        bool: {
          should: [
            { term: { [`${f.level}.keyword`]: lvl } },
            { term: { [f.level]: lvl } },
            { term: { [`${f.level}.keyword`]: lvl.toUpperCase() } },
            { term: { [f.level]: lvl.toLowerCase() } },
          ],
          minimum_should_match: 1,
        },
      });
    }
    if (options.queryText) {
      must.push({
        simple_query_string: {
          query: options.queryText,
          fields: [f.message, f.exception],
          default_operator: "and",
        },
      });
    }

    const encodedTargets = targets.map(encodeURIComponent).join(",");
    const data = await this.requestJson("POST", `/${encodedTargets}/_search`, `searching logs in ${targets.join(",")}`, {
      size,
      track_total_hits: true,
      sort: [{ [f.timestamp]: { order: options.sortOrder ?? "asc", unmapped_type: "date" } }],
      query: {
        bool: {
          filter,
          ...(must.length > 0 ? { must } : {}),
        },
      },
    });

    const hitsEnvelope = (data.hits ?? {}) as Record<string, unknown>;
    const rawHits = Array.isArray(hitsEnvelope.hits) ? (hitsEnvelope.hits as Record<string, unknown>[]) : [];
    const totalRaw = hitsEnvelope.total;
    const total =
      typeof totalRaw === "number"
        ? totalRaw
        : typeof totalRaw === "object" && totalRaw !== null && typeof (totalRaw as Record<string, unknown>).value === "number"
          ? ((totalRaw as Record<string, unknown>).value as number)
          : rawHits.length;

    const logs = rawHits.slice(0, size).map((hit) => this.formatLogHit(hit));
    return {
      targets,
      window,
      tookMs: data.took ?? null,
      totalHits: total,
      returned: logs.length,
      truncated: total > logs.length,
      logs,
    };
  }

  async searchCorrelation(
    options: {
      correlationIds: string[];
      target?: string;
      windowStartUtc?: string;
      windowEndUtc?: string;
      maxResults?: number;
      sortOrder?: "asc" | "desc";
    },
    nowMs?: number,
  ): Promise<Record<string, unknown>> {
    const cleanIds = Array.from(new Set(options.correlationIds.map((c) => c.trim()).filter((c) => c.length > 0)));
    if (cleanIds.length === 0) {
      throw new ToolError("BAD_INPUT", "correlationIds must contain at least one non-empty string.");
    }
    const targets = this.resolveTargets(options.target);
    const window = resolveBoundedWindow(options.windowStartUtc, options.windowEndUtc, this.config.maxWindowHours, nowMs);
    const size = clampMaxResults(this.config, options.maxResults);
    const f = this.config.fields;

    const encodedTargets = targets.map(encodeURIComponent).join(",");
    const data = await this.requestJson("POST", `/${encodedTargets}/_search`, `searching correlation IDs`, {
      size,
      track_total_hits: true,
      sort: [{ [f.timestamp]: { order: options.sortOrder ?? "asc", unmapped_type: "date" } }],
      query: {
        bool: {
          filter: [
            { range: { [f.timestamp]: { gte: window.startUtc, lte: window.endUtc } } },
            {
              bool: {
                should: [{ terms: { [`${f.correlationId}.keyword`]: cleanIds } }, { terms: { [f.correlationId]: cleanIds } }],
                minimum_should_match: 1,
              },
            },
          ],
        },
      },
    });

    const hitsEnvelope = (data.hits ?? {}) as Record<string, unknown>;
    const rawHits = Array.isArray(hitsEnvelope.hits) ? (hitsEnvelope.hits as Record<string, unknown>[]) : [];
    const logs = rawHits.slice(0, size).map((hit) => this.formatLogHit(hit));
    return {
      targets,
      correlationIds: cleanIds,
      window,
      tookMs: data.took ?? null,
      returned: logs.length,
      logs,
    };
  }

  async aggregateErrors(
    options: {
      target?: string;
      service?: string;
      levels?: string[];
      windowStartUtc?: string;
      windowEndUtc?: string;
      bucketSize?: number;
      useKeywordSubfield?: boolean;
    },
    nowMs?: number,
  ): Promise<Record<string, unknown>> {
    const targets = this.resolveTargets(options.target);
    const window = resolveBoundedWindow(options.windowStartUtc, options.windowEndUtc, this.config.maxWindowHours, nowMs);
    const f = this.config.fields;
    const bucketSize = Math.max(1, Math.min(options.bucketSize ?? 20, 100));
    const levels =
      options.levels && options.levels.length > 0
        ? options.levels
        : ["ERROR", "error", "Error", "FATAL", "fatal", "Fatal", "CRITICAL", "critical"];

    const filter: Record<string, unknown>[] = [
      { range: { [f.timestamp]: { gte: window.startUtc, lte: window.endUtc } } },
      {
        bool: {
          should: [{ terms: { [`${f.level}.keyword`]: levels } }, { terms: { [f.level]: levels } }],
          minimum_should_match: 1,
        },
      },
    ];
    if (options.service) {
      filter.push({
        bool: {
          should: [{ term: { [`${f.service}.keyword`]: options.service } }, { term: { [f.service]: options.service } }],
          minimum_should_match: 1,
        },
      });
    }

    const fieldForAgg = (field: string): string => (options.useKeywordSubfield ? `${field}.keyword` : field);
    const encodedTargets = targets.map(encodeURIComponent).join(",");
    const data = await this.requestJson("POST", `/${encodedTargets}/_search`, `aggregating errors`, {
      size: 0,
      track_total_hits: true,
      query: { bool: { filter } },
      aggs: {
        byService: { terms: { field: fieldForAgg(f.service), size: bucketSize, missing: "(unknown)" } },
        byLevel: { terms: { field: fieldForAgg(f.level), size: bucketSize, missing: "(unknown)" } },
        byException: { terms: { field: fieldForAgg(f.exception), size: bucketSize, missing: "(none)" } },
      },
    });

    const aggs = (data.aggregations ?? {}) as Record<string, { buckets?: Array<{ key: unknown; doc_count: number }> }>;
    const formatBuckets = (agg?: { buckets?: Array<{ key: unknown; doc_count: number }> }) =>
      (agg?.buckets ?? []).map((b) => ({ key: b.key, count: b.doc_count }));

    const hitsEnvelope = (data.hits ?? {}) as Record<string, unknown>;
    const totalRaw = hitsEnvelope.total;
    const totalErrors =
      typeof totalRaw === "number"
        ? totalRaw
        : typeof totalRaw === "object" && totalRaw !== null && typeof (totalRaw as Record<string, unknown>).value === "number"
          ? ((totalRaw as Record<string, unknown>).value as number)
          : 0;

    return {
      targets,
      window,
      tookMs: data.took ?? null,
      totalErrors,
      byService: formatBuckets(aggs.byService),
      byLevel: formatBuckets(aggs.byLevel),
      byException: formatBuckets(aggs.byException),
    };
  }
}
