import { describe, expect, it } from "vitest";
import { clampMaxResults, loadConfig, validateTargetPattern } from "../src/core/config.js";

describe("elasticsearch config", () => {
  it("loads valid config, supports ELASTICSEARCH_URL fallback, infers auth, and caps maxResults at 200", () => {
    const cfg = loadConfig({
      ELASTICSEARCH_URL: "https://es.example.com:9200/",
      ELASTICSEARCH_TARGETS: "logs-app-default, logs-gateway-*",
      ELASTICSEARCH_API_KEY: "ak_123",
      ELASTICSEARCH_MAX_RESULTS: "999",
      ES_FIELD_SERVICE: "Application",
    });
    expect(cfg.baseUrl).toBe("https://es.example.com:9200");
    expect(cfg.targets).toEqual(["logs-app-default", "logs-gateway-*"]);
    expect(cfg.auth).toEqual({ mode: "apikey", apiKey: "ak_123" });
    expect(cfg.maxResults).toBe(200);
    expect(clampMaxResults(cfg, 500)).toBe(200);
    expect(clampMaxResults(cfg, 15)).toBe(15);
    expect(cfg.fields.service).toBe("Application");
    expect(cfg.fields.timestamp).toBe("@timestamp");
  });

  it("infers bearer, basic, and none auth modes", () => {
    const base = { ELASTICSEARCH_BASE_URL: "https://es.example.com", ELASTICSEARCH_TARGETS: "logs-app" };
    expect(loadConfig(base).auth.mode).toBe("none");
    expect(loadConfig({ ...base, ELASTICSEARCH_BEARER_TOKEN: "tok" }).auth.mode).toBe("bearer");
    expect(loadConfig({ ...base, ELASTICSEARCH_USERNAME: "u", ELASTICSEARCH_PASSWORD: "p" }).auth.mode).toBe("basic");
  });

  it("rejects bare wildcards, _all, and traversal in ELASTICSEARCH_TARGETS", () => {
    expect(() => validateTargetPattern("*")).toThrow(/Invalid Elasticsearch target/i);
    expect(() => validateTargetPattern("_all")).toThrow(/Invalid Elasticsearch target/i);
    expect(() => validateTargetPattern("*logs")).toThrow(/Invalid Elasticsearch target/i);
    expect(() => validateTargetPattern("logs/../_cluster")).toThrow(/Invalid Elasticsearch target/i);
    expect(() => loadConfig({ ELASTICSEARCH_BASE_URL: "https://es.example.com" })).toThrow(/ELASTICSEARCH_TARGETS/i);
  });
});
