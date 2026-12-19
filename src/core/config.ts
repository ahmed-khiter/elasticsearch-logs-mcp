/**
 * Configuration loader for elasticsearch-logs-mcp.
 */

export type EsAuthMode = "none" | "apikey" | "bearer" | "basic";

export interface EsAuthConfig {
  mode: EsAuthMode;
  apiKey?: string;
  bearerToken?: string;
  username?: string;
  password?: string;
}

export interface EsFieldMappings {
  timestamp: string;
  businessKey: string;
  correlationId: string;
  service: string;
  level: string;
  message: string;
  exception: string;
}

export interface ElasticsearchConfig {
  baseUrl: string;
  targets: string[];
  auth: EsAuthConfig;
  timeoutMs: number;
  maxResults: number;
  hardMaxResults: number;
  maxWindowHours: number;
  fields: EsFieldMappings;
}

export const HARD_MAX_RESULTS = 200;

export class ConfigError extends Error {
  readonly code = "CONFIG_MISSING";
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

function readString(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = readString(env, name);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${name} must be a positive integer, got "${raw}".`, `Fix ${name} in your MCP client config.`);
  }
  return parsed;
}

/**
 * Validate an allowlisted Elasticsearch target (index, alias, data stream, or specific prefix pattern).
 * Rejects bare '*', '_all', leading wildcards, path traversal, slashes, query strings, and control chars.
 */
const SAFE_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\*)?$/;

export function validateTargetPattern(target: string): string {
  const trimmed = target.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 255 ||
    trimmed === "*" ||
    trimmed.toLowerCase() === "_all" ||
    trimmed.includes("..") ||
    !SAFE_TARGET_RE.test(trimmed)
  ) {
    throw new ConfigError(
      `Invalid Elasticsearch target "${target}" in ELASTICSEARCH_TARGETS.`,
      "Use explicit index/alias/data-stream names or prefix patterns like 'logs-app-*'. Bare '*' and '_all' are forbidden.",
    );
  }
  return trimmed;
}

const SAFE_FIELD_RE = /^[@A-Za-z_][A-Za-z0-9_.-]*$/;

function readField(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const val = readString(env, name) ?? fallback;
  if (!SAFE_FIELD_RE.test(val) || val.includes("..")) {
    throw new ConfigError(`Invalid Elasticsearch field mapping ${name}="${val}".`, `Set ${name} to a valid dotted field path.`);
  }
  return val;
}

function readAuth(env: NodeJS.ProcessEnv): EsAuthConfig {
  const explicit = readString(env, "ELASTICSEARCH_AUTH")?.toLowerCase();
  const apiKey = readString(env, "ELASTICSEARCH_API_KEY");
  const bearerToken = readString(env, "ELASTICSEARCH_BEARER_TOKEN");
  const username = readString(env, "ELASTICSEARCH_USERNAME");
  const password = readString(env, "ELASTICSEARCH_PASSWORD");

  let mode: EsAuthMode;
  if (explicit !== undefined) {
    if (!["none", "apikey", "bearer", "basic"].includes(explicit)) {
      throw new ConfigError(
        `ELASTICSEARCH_AUTH must be one of none, apikey, bearer, basic (got "${explicit}").`,
        "Set ELASTICSEARCH_AUTH to a valid mode or omit it to infer automatically.",
      );
    }
    mode = explicit as EsAuthMode;
  } else if (apiKey !== undefined) {
    mode = "apikey";
  } else if (bearerToken !== undefined) {
    mode = "bearer";
  } else if (username !== undefined && password !== undefined) {
    mode = "basic";
  } else {
    mode = "none";
  }

  if (mode === "apikey") {
    if (!apiKey) {
      throw new ConfigError("ELASTICSEARCH_AUTH=apikey requires ELASTICSEARCH_API_KEY.", "Set ELASTICSEARCH_API_KEY.");
    }
    return { mode, apiKey };
  }
  if (mode === "bearer") {
    if (!bearerToken) {
      throw new ConfigError("ELASTICSEARCH_AUTH=bearer requires ELASTICSEARCH_BEARER_TOKEN.", "Set ELASTICSEARCH_BEARER_TOKEN.");
    }
    return { mode, bearerToken };
  }
  if (mode === "basic") {
    if (!username || !password) {
      throw new ConfigError(
        "ELASTICSEARCH_AUTH=basic requires both ELASTICSEARCH_USERNAME and ELASTICSEARCH_PASSWORD.",
        "Set ELASTICSEARCH_USERNAME and ELASTICSEARCH_PASSWORD.",
      );
    }
    return { mode, username, password };
  }
  return { mode: "none" };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ElasticsearchConfig {
  const rawUrl = readString(env, "ELASTICSEARCH_BASE_URL") ?? readString(env, "ELASTICSEARCH_URL");
  if (!rawUrl) {
    throw new ConfigError(
      "ELASTICSEARCH_BASE_URL is not set (fallback ELASTICSEARCH_URL is also empty).",
      "Set ELASTICSEARCH_BASE_URL to your Elasticsearch URL (e.g. https://es.example.com:9200).",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ConfigError(`ELASTICSEARCH_BASE_URL is not a valid URL: "${rawUrl}".`, "Provide a valid http:// or https:// URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`ELASTICSEARCH_BASE_URL must use http:// or https:// (got "${parsed.protocol}").`, "Use http:// or https://.");
  }
  const baseUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;

  const rawTargets = readString(env, "ELASTICSEARCH_TARGETS");
  if (!rawTargets) {
    throw new ConfigError(
      "ELASTICSEARCH_TARGETS is not set.",
      "Set ELASTICSEARCH_TARGETS to a comma-separated allowlist of indices, aliases, or data streams.",
    );
  }
  const targets = Array.from(
    new Set(
      rawTargets
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
        .map(validateTargetPattern),
    ),
  );
  if (targets.length === 0) {
    throw new ConfigError("ELASTICSEARCH_TARGETS allowlist is empty.", "Provide at least one target index/alias/data stream.");
  }

  const auth = readAuth(env);
  const timeoutMs = readInt(env, "ELASTICSEARCH_TIMEOUT_MS", 30_000);
  const configuredMax = readInt(env, "ELASTICSEARCH_MAX_RESULTS", 50);
  const maxResults = Math.min(configuredMax, HARD_MAX_RESULTS);
  const maxWindowHours = readInt(env, "ELASTICSEARCH_MAX_WINDOW_HOURS", 48);

  const fields: EsFieldMappings = {
    timestamp: readField(env, "ES_FIELD_TIMESTAMP", "@timestamp"),
    businessKey: readField(env, "ES_FIELD_BUSINESS_KEY", "businessKey"),
    correlationId: readField(env, "ES_FIELD_CORRELATION_ID", "correlationId"),
    service: readField(env, "ES_FIELD_SERVICE", "service.name"),
    level: readField(env, "ES_FIELD_LEVEL", "log.level"),
    message: readField(env, "ES_FIELD_MESSAGE", "message"),
    exception: readField(env, "ES_FIELD_EXCEPTION", "error.type"),
  };

  return {
    baseUrl,
    targets,
    auth,
    timeoutMs,
    maxResults,
    hardMaxResults: HARD_MAX_RESULTS,
    maxWindowHours,
    fields,
  };
}

export function clampMaxResults(config: ElasticsearchConfig, requested?: number): number {
  if (requested === undefined) return config.maxResults;
  return Math.max(1, Math.min(Math.trunc(requested), config.hardMaxResults));
}
