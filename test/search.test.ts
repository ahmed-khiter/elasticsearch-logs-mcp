import { describe, expect, it, vi } from "vitest";
import { ElasticsearchLogsClient, flattenMappingProperties } from "../src/core/client.js";
import { loadConfig } from "../src/core/config.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const cfg = loadConfig({
  ELASTICSEARCH_BASE_URL: "https://es.example.com:9200",
  ELASTICSEARCH_TARGETS: "logs-app,logs-gw-*",
  ELASTICSEARCH_API_KEY: "test_key",
  ELASTICSEARCH_MAX_WINDOW_HOURS: "48",
});

describe("ElasticsearchLogsClient", () => {
  it("probes server info with size:0 and sends ApiKey Authorization header", async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://es.example.com:9200/logs-app/_search");
      expect(init?.method).toBe("POST");
      expect((init?.headers as Record<string, string>).Authorization).toBe("ApiKey test_key");
      expect(JSON.parse(String(init?.body))).toEqual({ size: 0, track_total_hits: false });
      return jsonResponse({ took: 4, _shards: { total: 1, successful: 1, failed: 0 } });
    });

    const client = new ElasticsearchLogsClient(cfg, mockFetch as unknown as typeof fetch);
    const info = await client.getServerInfo();
    expect(info.reachable).toBe(true);
    expect(info.probedTarget).toBe("logs-app");
  });

  it("flattens nested mapping properties and subfields", async () => {
    const flat = flattenMappingProperties({
      "@timestamp": { type: "date" },
      service: { properties: { name: { type: "text", fields: { keyword: { type: "keyword" } } } } },
    });
    expect(flat).toEqual([
      { field: "@timestamp", type: "date" },
      { field: "service.name", type: "text" },
      { field: "service.name.keyword", type: "keyword" },
    ]);

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://es.example.com:9200/logs-app/_mapping");
      expect(init?.method).toBe("GET");
      return jsonResponse({
        "logs-app-000001": {
          mappings: {
            properties: {
              "@timestamp": { type: "date" },
              message: { type: "text" },
            },
          },
        },
      });
    });

    const client = new ElasticsearchLogsClient(cfg, mockFetch as unknown as typeof fetch);
    const res = await client.getMapping({ target: "logs-app" });
    expect(res.fieldCount).toBe(2);
    expect(res.matchedIndices).toEqual(["logs-app-000001"]);
  });

  it("searches logs with bounded window, enforces target allowlist, and redacts secrets", async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://es.example.com:9200/logs-app/_search");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.size).toBe(10);
      return jsonResponse({
        took: 9,
        hits: {
          total: { value: 1 },
          hits: [
            {
              _index: "logs-app-0001",
              _id: "h1",
              _source: {
                "@timestamp": "2026-05-10T10:00:00Z",
                businessKey: "REQ-42",
                correlationId: "corr-99",
                service: { name: "billing" },
                log: { level: "ERROR" },
                message: "Auth failed with Bearer secretTokenValue99999",
              },
            },
          ],
        },
      });
    });

    const client = new ElasticsearchLogsClient(cfg, mockFetch as unknown as typeof fetch);

    await expect(client.searchLogs({ target: "unauthorized-index" })).rejects.toThrow(/not in ELASTICSEARCH_TARGETS/i);

    const res = await client.searchLogs({
      target: "logs-app",
      businessKey: "REQ-42",
      service: "billing",
      level: "ERROR",
      queryText: "Auth failed",
      windowStartUtc: "2026-05-10T09:00:00Z",
      windowEndUtc: "2026-05-10T11:00:00Z",
      maxResults: 10,
    });
    expect(res.totalHits).toBe(1);
    const logs = res.logs as Array<Record<string, unknown>>;
    expect(logs[0]!.businessKey).toBe("REQ-42");
    expect(logs[0]!.message).toContain("Bearer [REDACTED_TOKEN]");
    expect(logs[0]!.message).not.toContain("secretTokenValue99999");
  });

  it("supports correlation search and error aggregation", async () => {
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.aggs) {
        return jsonResponse({
          took: 6,
          hits: { total: { value: 12 }, hits: [] },
          aggregations: {
            byService: { buckets: [{ key: "orders", doc_count: 10 }] },
            byLevel: { buckets: [{ key: "ERROR", doc_count: 12 }] },
            byException: { buckets: [{ key: "TimeoutException", doc_count: 8 }] },
          },
        });
      }
      return jsonResponse({
        took: 3,
        hits: {
          total: { value: 1 },
          hits: [
            {
              _index: "logs-app-1",
              _id: "c1",
              _source: { "@timestamp": "2026-05-10T10:00:00Z", correlationId: "cid-1", message: "ok" },
            },
          ],
        },
      });
    });

    const client = new ElasticsearchLogsClient(cfg, mockFetch as unknown as typeof fetch);
    const corr = await client.searchCorrelation({
      correlationIds: ["cid-1"],
      windowStartUtc: "2026-05-10T09:00:00Z",
      windowEndUtc: "2026-05-10T11:00:00Z",
    });
    expect(corr.returned).toBe(1);

    const agg = await client.aggregateErrors({
      windowStartUtc: "2026-05-10T09:00:00Z",
      windowEndUtc: "2026-05-10T11:00:00Z",
    });
    expect(agg.totalErrors).toBe(12);
    expect(agg.byService).toEqual([{ key: "orders", count: 10 }]);
    expect(agg.byException).toEqual([{ key: "TimeoutException", count: 8 }]);
  });
});
