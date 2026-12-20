import posthog from '../posthog';

/**
 * PostHog AI Observability for the desktop build. Every desktop model call goes
 * through the Electron AI bridge (`getBackend().ai`), so wrapping that one object
 * covers OpenRouter, Claude and Codex chat completions plus agent runs. The web
 * build is captured server-side by `server/ai-proxy`, so it is never wrapped.
 *
 * Capture is fire-and-forget: it never delays, changes or fails a model call.
 * Prompt and completion text is sent with each `$ai_generation`. To stop that,
 * drop `$ai_input` and `$ai_output_choices` below (see the privacy-mode docs:
 * https://posthog.com/docs/ai-observability/privacy-mode).
 */

type AiBridge = NonNullable<Window['ai']>;

const PROVIDER_BY_BACKEND: Record<AiChatBackend, string> = {
  openrouter: 'openrouter',
  claude: 'anthropic',
  codex: 'openai',
};

/** Keeps one event well under PostHog's size limit. */
const MAX_TEXT = 100_000;
const clip = (text: string) => (text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text);

/** `$ai_trace_id` only allows letters, numbers and `- _ ~ . @ ( ) ! ' : |`. */
const safeId = (id: string) => id.replace(/[^A-Za-z0-9\-_~.@()!':|]/g, '_');

const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function usageProperties(usage: unknown): Record<string, unknown> {
  if (!usage || typeof usage !== 'object') return {};
  const u = usage as Record<string, unknown>;
  const details = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
  const input = num(u.prompt_tokens) ?? num(u.input_tokens);
  const output = num(u.completion_tokens) ?? num(u.output_tokens);
  const cacheRead = num(details.cached_tokens) ?? num(u.cache_read_input_tokens) ?? num(u.cached_input_tokens);
  const cost = num(u.cost);
  return {
    ...(input !== undefined ? { $ai_input_tokens: input } : {}),
    ...(output !== undefined ? { $ai_output_tokens: output } : {}),
    ...(cacheRead
      ? {
          $ai_cache_read_input_tokens: cacheRead,
          // Anthropic-style usage reports input tokens without the cached ones.
          $ai_cache_reporting_exclusive: 'cache_read_input_tokens' in u,
        }
      : {}),
    // OpenRouter reports the real cost, so keep it instead of re-pricing from tokens.
    ...(cost !== undefined && cost > 0 ? { $ai_total_cost_usd: cost, $ai_cost_passthrough: true } : {}),
  };
}

function sessionId(): string | undefined {
  try {
    const id = posthog.get_session_id();
    return id ? safeId(id) : undefined;
  } catch {
    return undefined;
  }
}

function captureGeneration(
  request: AiChatCompletionsRequest,
  startedAt: number,
  firstTokenAt: number | undefined,
  stream: boolean,
  outcome: { result: AiChatCompletionsResult } | { error: unknown },
): void {
  try {
    if (!posthog.__loaded) return;
    const backend: AiChatBackend = request.backend ?? 'openrouter';
    const result = 'result' in outcome ? outcome.result : undefined;
    const session = sessionId();
    posthog.capture('$ai_generation', {
      // The workflow's trace id when the caller supplied one, so its calls group into one trace.
      $ai_trace_id: safeId(request.traceId ?? crypto.randomUUID()),
      ...(session ? { $ai_session_id: session } : {}),
      $ai_span_name: request.operation ?? 'chat_completion',
      $ai_model: result?.model ?? request.model ?? backend,
      $ai_provider: PROVIDER_BY_BACKEND[backend],
      $ai_input: request.messages.map(({ role, content }) => ({ role, content: clip(content) })),
      ...(result ? { $ai_output_choices: [{ role: 'assistant', content: clip(result.content) }] } : {}),
      ...usageProperties(result?.usage),
      $ai_latency: (Date.now() - startedAt) / 1000,
      $ai_stream: stream,
      ...(stream && firstTokenAt !== undefined ? { $ai_time_to_first_token: (firstTokenAt - startedAt) / 1000 } : {}),
      ...(request.temperature !== undefined ? { $ai_temperature: request.temperature } : {}),
      ...(request.max_tokens !== undefined ? { $ai_max_tokens: request.max_tokens } : {}),
      ...('error' in outcome
        ? { $ai_is_error: true, $ai_error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) }
        : {}),
    });
  } catch {
    /* analytics must never affect a model call */
  }
}

function captureAgentRun(
  request: AiAgentRunRequest,
  startedAt: number,
  outcome: { result: AiAgentRunResult } | { error: unknown },
): void {
  try {
    if (!posthog.__loaded) return;
    const session = sessionId();
    posthog.capture('$ai_span', {
      $ai_trace_id: safeId(crypto.randomUUID()),
      ...(session ? { $ai_session_id: session } : {}),
      $ai_span_name: `agent_run_${request.agentProviderId ?? 'codex'}`,
      $ai_input_state: clip(request.prompt),
      ...('result' in outcome ? { $ai_output_state: clip(outcome.result.finalResponse ?? '') } : {}),
      $ai_latency: (Date.now() - startedAt) / 1000,
      ...('error' in outcome
        ? { $ai_is_error: true, $ai_error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) }
        : {}),
    });
  } catch {
    /* analytics must never affect an agent run */
  }
}

const wrapped = new WeakMap<object, AiBridge>();

/** Returns the AI bridge with chat completions, streams and agent runs reported to PostHog. */
export function withLlmCapture(ai: AiBridge | undefined): AiBridge | undefined {
  if (!ai) return ai;
  const cached = wrapped.get(ai);
  if (cached) return cached;

  const bridge: AiBridge = {
    ...ai,
    chatCompletions: async (request) => {
      const startedAt = Date.now();
      try {
        const result = await ai.chatCompletions(request);
        captureGeneration(request, startedAt, undefined, false, { result });
        return result;
      } catch (error) {
        captureGeneration(request, startedAt, undefined, false, { error });
        throw error;
      }
    },
    ...(typeof ai.chatStream === 'function'
      ? {
          chatStream: async (request: AiChatStreamRequest) => {
            const startedAt = Date.now();
            let firstTokenAt: number | undefined;
            const stop = ai.onChatDelta?.((event) => {
              if (event.streamId === request.streamId && firstTokenAt === undefined) firstTokenAt = Date.now();
            });
            try {
              const result = await ai.chatStream!(request);
              captureGeneration(request, startedAt, firstTokenAt, true, { result });
              return result;
            } catch (error) {
              captureGeneration(request, startedAt, firstTokenAt, true, { error });
              throw error;
            } finally {
              stop?.();
            }
          },
        }
      : {}),
    ...(typeof ai.agentRun === 'function'
      ? {
          agentRun: async (request: AiAgentRunRequest) => {
            const startedAt = Date.now();
            try {
              const result = await ai.agentRun(request);
              captureAgentRun(request, startedAt, { result });
              return result;
            } catch (error) {
              captureAgentRun(request, startedAt, { error });
              throw error;
            }
          },
        }
      : {}),
  };
  wrapped.set(ai, bridge);
  return bridge;
}
