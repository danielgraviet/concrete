import { PostHog } from "posthog-node";
import type { Env } from "./config";

/** One OpenRouter chat completion, as PostHog AI Observability wants it. */
export interface GenerationRecord {
  /** Verified Firebase uid of the caller (same id the web app passes to posthog.identify). */
  distinctId: string;
  /** One id per request: every proxied call is its own turn. */
  traceId: string;
  operation?: string;
  model: string;
  input: Array<{ role: string; content: string }>;
  output?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  /** USD cost OpenRouter reported for the call, when known. */
  costUsd?: number;
  latencySeconds: number;
  timeToFirstTokenSeconds?: number;
  stream: boolean;
  temperature: number;
  maxTokens: number;
  stopReason?: string | null;
  /** Mapped error code when the call failed. */
  error?: string;
  httpStatus?: number;
}

export interface LlmAnalytics {
  captureGeneration(record: GenerationRecord): void;
  /** Sends one structured line to PostHog Logs. Only lines written through this method are exported. */
  log(level: "info" | "warn" | "error", body: string, attributes?: Record<string, string | number | boolean>): void;
  /** Never rejects; hand it to `waitUntil`. */
  flush(): Promise<void>;
}

// Isolate-scoped so the client (and its queue) is created once, not per request.
let cached: { token: string; host: string | undefined; analytics: LlmAnalytics } | null = null;
let warnedMissing = false;

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * PostHog AI Observability for the OpenRouter calls this Worker makes. Returns null (and warns once)
 * when POSTHOG_PROJECT_TOKEN is not configured: analytics must never stop the Worker from serving.
 */
export function getLlmAnalytics(env: Env): LlmAnalytics | null {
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
  if (cached && cached.token === token && cached.host === host) return cached.analytics;
  try {
    const client = new PostHog(token, {
      ...(host ? { host } : {}),
      // Workers have no long-lived timers: send each event immediately and flush via ctx.waitUntil.
      flushAt: 1,
      flushInterval: 0,
      // Capture prompt and completion content. Set to true to leave $ai_input / $ai_output_choices out.
      privacyMode: false,
      // PostHog Logs: only lines sent through `analytics.log` below are exported; console output is not.
      logs: { serviceName: "concrete-ai-proxy" },
    });
    const analytics: LlmAnalytics = {
      captureGeneration(r) {
        try {
          client.captureAi({
            distinctId: r.distinctId,
            event: "$ai_generation",
            properties: {
              $ai_trace_id: r.traceId,
              // The proxy is stateless and the client sends no conversation id, so no session.
              $ai_session_id: null,
              $ai_span_name: r.operation ?? "chat",
              $ai_model: r.model,
              $ai_provider: "openrouter",
              $ai_base_url: OPENROUTER_BASE_URL,
              $ai_request_url: `${OPENROUTER_BASE_URL}/chat/completions`,
              $ai_input: r.input,
              ...(r.output !== undefined ? { $ai_output_choices: [{ role: "assistant", content: r.output }] } : {}),
              ...(r.inputTokens !== undefined ? { $ai_input_tokens: r.inputTokens } : {}),
              ...(r.outputTokens !== undefined ? { $ai_output_tokens: r.outputTokens } : {}),
              ...(r.cacheReadTokens ? { $ai_cache_read_input_tokens: r.cacheReadTokens, $ai_cache_reporting_exclusive: false } : {}),
              // OpenRouter reports the real cost, so keep it instead of re-pricing from tokens.
              ...(r.costUsd !== undefined && r.costUsd > 0 ? { $ai_total_cost_usd: r.costUsd, $ai_cost_passthrough: true } : {}),
              $ai_latency: r.latencySeconds,
              ...(r.timeToFirstTokenSeconds !== undefined ? { $ai_time_to_first_token: r.timeToFirstTokenSeconds } : {}),
              $ai_stream: r.stream,
              $ai_temperature: r.temperature,
              $ai_max_tokens: r.maxTokens,
              ...(r.stopReason ? { $ai_stop_reason: r.stopReason } : {}),
              ...(r.httpStatus !== undefined ? { $ai_http_status: r.httpStatus } : {}),
              ...(r.error ? { $ai_is_error: true, $ai_error: r.error } : {}),
            },
          });
        } catch (err) {
          console.warn(`PostHog AI capture failed: ${String(err)}`);
        }
      },
      log(level, body, attributes) {
        try {
          client.logger[level](body, attributes);
        } catch (err) {
          console.warn(`PostHog log capture failed: ${String(err)}`);
        }
      },
      async flush() {
        try {
          await client.flush();
        } catch {
          /* analytics must never fail the request */
        }
      },
    };
    cached = { token, host, analytics };
    return analytics;
  } catch (err) {
    console.warn(`PostHog AI Observability disabled: ${String(err)}`);
    return null;
  }
}
