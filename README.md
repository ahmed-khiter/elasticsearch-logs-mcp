# elasticsearch-logs-mcp

Strictly read-only Model Context Protocol (MCP) server for **Elasticsearch log search and error aggregation**, built with TypeScript, `@modelcontextprotocol/sdk`, `zod`, and native Node `fetch` (zero extra runtime dependencies).

## Quick Start (`npx`)

```json
{
  "mcpServers": {
    "elasticsearch-logs": {
      "command": "npx",
      "args": ["-y", "elasticsearch-logs-mcp"],
      "env": {
        "ELASTICSEARCH_BASE_URL": "https://es.example.com:9200",
        "ELASTICSEARCH_TARGETS": "logs-app-default,logs-gateway-*",
        "ELASTICSEARCH_API_KEY": "your_api_key"
      }
    }
  }
}
```

## Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `ELASTICSEARCH_BASE_URL` | Yes (or `ELASTICSEARCH_URL`) | — | Elasticsearch cluster base URL. |
| `ELASTICSEARCH_TARGETS` | Yes | — | Comma-separated allowlist of indices, aliases, or specific prefix patterns (`*` and `_all` rejected). |
| `ELASTICSEARCH_AUTH` | No | Inferred | One of `none`, `apikey`, `bearer`, `basic`. |
| `ELASTICSEARCH_API_KEY` | When `apikey` | — | Elasticsearch API key (`Authorization: ApiKey ...`). |
| `ELASTICSEARCH_BEARER_TOKEN` | When `bearer` | — | Bearer token (`Authorization: Bearer ...`). |
| `ELASTICSEARCH_USERNAME` / `ELASTICSEARCH_PASSWORD` | When `basic` | — | Basic authentication credentials. |
| `ELASTICSEARCH_TIMEOUT_MS` | No | `30000` | Request timeout in milliseconds. |
| `ELASTICSEARCH_MAX_RESULTS` | No | `50` | Default hits returned per query (hard cap `200`). |
| `ELASTICSEARCH_MAX_WINDOW_HOURS` | No | `48` | Maximum permitted UTC search window span in hours. |
| `ES_FIELD_TIMESTAMP` | No | `@timestamp` | Timestamp field path. |
| `ES_FIELD_BUSINESS_KEY` | No | `businessKey` | Business key / request ID field path. |
| `ES_FIELD_CORRELATION_ID` | No | `correlationId` | Correlation / trace ID field path. |
| `ES_FIELD_SERVICE` | No | `service.name` | Service name field path. |
| `ES_FIELD_LEVEL` | No | `log.level` | Log severity level field path. |
| `ES_FIELD_MESSAGE` | No | `message` | Log message field path. |
| `ES_FIELD_EXCEPTION` | No | `error.type` | Exception type field path for error aggregations. |

## Safety Guards

- **Strictly read-only endpoints**: Only invokes `POST /<target>/_search` and `GET /<target>/_mapping`.
- **Target allowlist**: Rejects bare `*`, `_all`, path traversal, and any target not explicitly listed in `ELASTICSEARCH_TARGETS`.
- **Bounded UTC time window**: Refuses any query whose UTC time span exceeds `ELASTICSEARCH_MAX_WINDOW_HOURS`.
- **Automatic secret redaction**: Scrubs JWTs, `Bearer`/`ApiKey`/`Basic` headers, private keys, and password/secret/token fields before returning log excerpts.
- **400 KB output cap**: Automatically trims oversized payloads cleanly.

## Tools (6 Read-Only)

1. `elasticsearch_server_info` — Read-only `size: 0` probe on the first target + active config & field mappings.
2. `elasticsearch_list_targets` — Lists configured targets and field mappings (no network call).
3. `elasticsearch_get_mapping` — Flattens `GET /<target>/_mapping` into field paths and types.
4. `elasticsearch_search_logs` — Structured log search by `businessKey`, `queryText`, `service`, `level`, and bounded UTC window.
5. `elasticsearch_search_correlation` — Exact `correlationIds` lookup across allowlisted targets.
6. `elasticsearch_aggregate_errors` — Terms aggregation by service, level, and exception type.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

## License

MIT
