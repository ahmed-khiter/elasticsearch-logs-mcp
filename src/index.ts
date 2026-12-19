#!/usr/bin/env node
/**
 * elasticsearch-logs-mcp entry point.
 */

import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig, type ElasticsearchConfig } from "./core/config.js";
import { ok } from "./core/result.js";
import { registerReadTools } from "./tools/read.js";

const SERVER_NAME = "elasticsearch-logs-mcp";
const SERVER_VERSION = ((): string => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const instructions = [
  "Strictly read-only tools for searching and aggregating application logs in Elasticsearch.",
  "Start with elasticsearch_list_targets or elasticsearch_server_info to confirm allowlisted indices and field mappings.",
  "All searches enforce target allowlists, bounded UTC time windows, secret/JWT redaction, and a 400 KB payload cap.",
].join(" ");

async function main(): Promise<void> {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions });

  let config: ElasticsearchConfig | undefined;
  let configError: ConfigError | undefined;
  try {
    config = loadConfig();
  } catch (error) {
    configError = error instanceof ConfigError ? error : new ConfigError(String(error), "Check the MCP client configuration.");
  }

  if (config) {
    registerReadTools(server, config);
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        server: SERVER_NAME,
        event: "started",
        baseUrl: config.baseUrl,
        authMode: config.auth.mode,
        targets: config.targets,
        maxWindowHours: config.maxWindowHours,
      })}\n`,
    );
  } else {
    server.registerTool(
      "elasticsearch_server_info",
      {
        title: "Configuration problem",
        description: "Report why elasticsearch-logs-mcp cannot reach Elasticsearch. Fix the reported environment variable and restart.",
        inputSchema: {},
        annotations: { readOnlyHint: true },
      },
      async () => ok({ configured: false, error: { code: configError?.code, message: configError?.message, hint: configError?.hint } }),
    );
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        server: SERVER_NAME,
        event: "config_error",
        message: configError?.message,
        hint: configError?.hint,
      })}\n`,
    );
  }

  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), server: SERVER_NAME, event: "fatal", message: (error as Error).message })}\n`);
  process.exit(1);
});
