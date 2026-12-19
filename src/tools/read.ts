/**
 * 6 strictly read-only Elasticsearch log search tools.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ElasticsearchConfig } from "../core/config.js";
import { ElasticsearchLogsClient } from "../core/client.js";
import { ok, handler } from "../core/result.js";

export function registerReadTools(server: McpServer, config: ElasticsearchConfig): void {
  const client = new ElasticsearchLogsClient(config);

  const targetSchema = z
    .string()
    .optional()
    .describe(`Optional single target from ELASTICSEARCH_TARGETS (${config.targets.join(", ")}). Omit to search all allowlisted targets.`);

  const windowStartSchema = z
    .string()
    .optional()
    .describe(`UTC ISO-8601 window start (e.g. '2026-05-01T00:00:00Z'). Span cannot exceed ${config.maxWindowHours}h.`);

  const windowEndSchema = z
    .string()
    .optional()
    .describe("UTC ISO-8601 window end (defaults to current UTC time).");

  // 1. elasticsearch_server_info
  server.registerTool(
    "elasticsearch_server_info",
    {
      title: "Elasticsearch Server Info & Connectivity Check",
      description:
        "Run a read-only size:0 probe against the first configured target and return cluster reachability, configured targets, auth mode, window caps, and field mappings.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async () => ok(await client.getServerInfo())),
  );

  // 2. elasticsearch_list_targets
  server.registerTool(
    "elasticsearch_list_targets",
    {
      title: "List Configured Log Targets & Field Mappings",
      description: "Return the allowlisted indices/aliases/data streams and configured ES_FIELD_* mappings without making a network call.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    handler(async () => ok(client.listTargets())),
  );

  // 3. elasticsearch_get_mapping
  server.registerTool(
    "elasticsearch_get_mapping",
    {
      title: "Get Target Field Mapping",
      description: "Read GET /<target>/_mapping and return flattened field paths and Elasticsearch types (useful for checking keyword vs text fields).",
      inputSchema: {
        target: targetSchema,
        fieldContains: z.string().optional().describe("Optional case-insensitive substring filter on field path."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async (args) => ok(await client.getMapping(args))),
  );

  // 4. elasticsearch_search_logs
  server.registerTool(
    "elasticsearch_search_logs",
    {
      title: "Search Application Logs",
      description:
        "Search allowlisted log targets within a bounded UTC time window by businessKey, queryText, service, and/or level. Returns secret-redacted, time-ordered log excerpts.",
      inputSchema: {
        businessKey: z.string().optional().describe("Exact business key / request identifier to match."),
        queryText: z.string().optional().describe("Free-text query matched against the message and exception fields."),
        service: z.string().optional().describe("Service name filter."),
        level: z.string().optional().describe("Log level filter (e.g. ERROR, WARN, INFO)."),
        target: targetSchema,
        windowStartUtc: windowStartSchema,
        windowEndUtc: windowEndSchema,
        maxResults: z.number().int().min(1).max(200).optional().describe("Maximum log entries to return (hard cap 200)."),
        sortOrder: z.enum(["asc", "desc"]).optional().describe("Timestamp sort order. Default 'asc' (chronological)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async (args) => ok(await client.searchLogs(args))),
  );

  // 5. elasticsearch_search_correlation
  server.registerTool(
    "elasticsearch_search_correlation",
    {
      title: "Search Logs by Correlation ID",
      description: "Trace exact correlationIds across allowlisted log targets within a bounded UTC time window.",
      inputSchema: {
        correlationIds: z
          .union([z.string().min(1), z.array(z.string().min(1)).min(1).max(50)])
          .describe("One correlation ID string or an array of up to 50 correlation IDs."),
        target: targetSchema,
        windowStartUtc: windowStartSchema,
        windowEndUtc: windowEndSchema,
        maxResults: z.number().int().min(1).max(200).optional().describe("Maximum log entries to return (hard cap 200)."),
        sortOrder: z.enum(["asc", "desc"]).optional().describe("Timestamp sort order. Default 'asc'."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async (args) => {
      const ids = Array.isArray(args.correlationIds) ? args.correlationIds : [args.correlationIds];
      return ok(
        await client.searchCorrelation({
          correlationIds: ids,
          target: args.target,
          windowStartUtc: args.windowStartUtc,
          windowEndUtc: args.windowEndUtc,
          maxResults: args.maxResults,
          sortOrder: args.sortOrder,
        }),
      );
    }),
  );

  // 6. elasticsearch_aggregate_errors
  server.registerTool(
    "elasticsearch_aggregate_errors",
    {
      title: "Aggregate Errors by Service, Level & Exception",
      description: "Run terms aggregations on error-level logs by service, level, and exception type within a bounded UTC time window.",
      inputSchema: {
        target: targetSchema,
        service: z.string().optional().describe("Optional service name filter."),
        levels: z.array(z.string().min(1)).optional().describe("Optional list of log levels to aggregate. Defaults to ERROR/FATAL/CRITICAL variants."),
        windowStartUtc: windowStartSchema,
        windowEndUtc: windowEndSchema,
        bucketSize: z.number().int().min(1).max(100).optional().describe("Maximum buckets per aggregation. Default 20."),
        useKeywordSubfield: z
          .boolean()
          .optional()
          .describe("Set true if service/level/exception fields are mapped as text with .keyword subfields."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    handler(async (args) => ok(await client.aggregateErrors(args))),
  );
}
