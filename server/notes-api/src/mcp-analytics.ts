import { PostHogMCP } from "@posthog/mcp";
import type { Env } from "./config";

// Isolate-scoped so the client (and its queue) is created once, not per request.
let cached: { token: string; host: string | undefined; client: PostHogMCP } | null = null;
let warnedMissing = false;

/**
 * PostHog MCP analytics client for the `/mcp` dispatcher. Returns null (and warns once) when
 * POSTHOG_PROJECT_TOKEN is not configured: analytics must never stop the worker from serving.
 */
export function getMcpAnalytics(env: Env): PostHogMCP | null {
  const token = (env.POSTHOG_PROJECT_TOKEN ?? "").trim();
  if (!token) {
    if (!warnedMissing) {
      warnedMissing = true;
      console.warn(
        "POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN is configured",
      );
    }
    return null;
  }
  const host = (env.POSTHOG_HOST ?? "").trim() || undefined;
  if (cached && cached.token === token && cached.host === host) return cached.client;
  try {
    const client = new PostHogMCP(token, {
      ...(host ? { host } : {}),
      // Workers have no long-lived timers: send each event immediately and flush via ctx.waitUntil.
      flushAt: 1,
      flushInterval: 0,
      enableExceptionAutocapture: true,
    });
    cached = { token, host, client };
    return client;
  } catch (err) {
    console.warn(`PostHog MCP analytics disabled: ${String(err)}`);
    return null;
  }
}
