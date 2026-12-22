<!-- posthog:setup:start -->
## PostHog

This folder sends data to PostHog project 829318 on https://us.posthog.com, set in `posthog.json`. Start PostHog tasks with these commands:

- Adding tracking for a new feature: `hog skills read instrument-product-analytics`
- Feature flags and experiments: `hog skills read instrument-feature-flags`, `hog skills read instrument-experiments`
- Debugging errors (error tracking): `hog skills read instrument-error-tracking`
- Logs, metrics, and tracing (APM): `hog skills read instrument-logs`, `hog skills read instrument-metrics`, `hog skills read instrument-tracing`
- Querying data from other tools (data warehouse): `hog skills read instrument-data-warehouse`
- Tracking how agents use an MCP server (MCP analytics): `hog skills read instrument-mcp-analytics`
- Checking metrics or answering product questions: pass the HogQL on stdin, as in `hog query run - < query.sql` (see `hog skills search query data` for how to write HogQL)
- Sending PostHog's browser requests through the app's own domain (reverse proxy): `hog skills read instrument-reverse-proxy`
- Anything else: `hog skills search <keywords>`
<!-- posthog:setup:end -->

## Cleanup

Always delete `node_modules` directories after finishing tests, builds, and deploys to reclaim disk space:

```sh
rm -rf node_modules server/notes-api/node_modules server/ai-proxy/node_modules
```

Only remove them after all verification commands (and any requested deploys, e.g. `wrangler deploy`) have succeeded. Do not delete them if you were only reading/editing files and never installed them, or if the user explicitly asks to keep them for follow-up local commands.

