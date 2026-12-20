/**
 * Live system health checks for `app.useconcrete.app/health`.
 * Pure & dependency-injectable so it can be unit-tested without a browser.
 */

export type SystemStatus = 'operational' | 'degraded' | 'down' | 'unconfigured';

export type CheckGroup = 'Core' | 'AI Proxy' | 'Notes & Learning API';

export interface SystemCheck {
  id: string;
  label: string;
  group: CheckGroup;
  status: SystemStatus;
  latencyMs: number | null;
  detail: string;
  url?: string;
}

export interface HealthReport {
  overall: Exclude<SystemStatus, 'unconfigured'>;
  checkedAt: string;
  checks: SystemCheck[];
}

export interface RunHealthChecksOptions {
  /** 'firebase' | 'demo' */
  mode: 'firebase' | 'demo';
  /** Base URL for `server/ai-proxy`, if configured. */
  aiProxyUrl?: string;
  /** Base URL for `server/notes-api`, if configured. */
  notesApiUrl?: string;
  /** Optional browser online flag (`navigator.onLine`). */
  online?: boolean;
  /** Per-probe timeout in ms (default 5000). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
}

interface ProbeResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  json: Record<string, unknown> | null;
  error?: string;
}

function cleanBase(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/\/+$/, '');
}

async function probeJson(
  url: string,
  fetchImpl: typeof fetch,
  now: () => number,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<ProbeResult> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = now();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Math.round(now() - start));
    let parsed: Record<string, unknown> | null = null;
    try {
      const data = await res.json();
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        parsed = data as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    return { ok: res.ok, status: res.status, latencyMs, json: parsed };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(now() - start));
    const aborted = controller.signal.aborted && !parentSignal?.aborted;
    const message = aborted ? `Timed out after ${timeoutMs}ms` : err instanceof Error ? err.message : 'Network error';
    return { ok: false, status: 0, latencyMs, json: null, error: message };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

export function summarizeOverallStatus(checks: SystemCheck[]): Exclude<SystemStatus, 'unconfigured'> {
  const active = checks.filter((c) => c.status !== 'unconfigured');
  if (active.length === 0) return 'operational';
  const hasDown = active.some((c) => c.status === 'down');
  const hasDegraded = active.some((c) => c.status === 'degraded');
  const hasOperational = active.some((c) => c.status === 'operational');
  if (hasDown && !hasOperational) return 'down';
  if (hasDown || hasDegraded) return 'degraded';
  return 'operational';
}

export async function runHealthChecks(opts: RunHealthChecksOptions): Promise<HealthReport> {
  const fetchImpl = opts.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const now = opts.now ?? (() => Date.now());
  const timeoutMs = opts.timeoutMs ?? 5000;
  const online = opts.online ?? true;
  const aiProxyUrl = cleanBase(opts.aiProxyUrl);
  const notesApiUrl = cleanBase(opts.notesApiUrl);

  const checks: SystemCheck[] = [
    {
      id: 'web-app',
      label: 'Web App',
      group: 'Core',
      status: online ? 'operational' : 'down',
      latencyMs: null,
      detail: online ? 'Loaded and online' : 'Browser reports offline',
    },
    {
      id: 'cloud-auth',
      label: 'Cloud Workspace & Auth',
      group: 'Core',
      status: opts.mode === 'firebase' ? (online ? 'operational' : 'degraded') : 'unconfigured',
      latencyMs: null,
      detail: opts.mode === 'firebase' ? 'Firebase configured' : 'Demo mode (Firebase env vars not set)',
    },
  ];

  const tasks: Array<Promise<SystemCheck[]>> = [];

  if (aiProxyUrl) {
    tasks.push(
      probeJson(`${aiProxyUrl}/health`, fetchImpl, now, timeoutMs, opts.signal).then((probe) => {
        const up = probe.ok && probe.json?.ok === true;
        return [
          {
            id: 'ai-proxy',
            label: 'AI Proxy Worker',
            group: 'AI Proxy',
            status: up ? 'operational' : probe.ok ? 'degraded' : 'down',
            latencyMs: probe.latencyMs,
            detail: up
              ? 'Healthy (OpenRouter proxy & file storage)'
              : probe.error ?? `HTTP ${probe.status}${probe.json?.error ? `: ${String(probe.json.error)}` : ''}`,
            url: aiProxyUrl,
          },
        ];
      }),
    );
  } else {
    checks.push({
      id: 'ai-proxy',
      label: 'AI Proxy Worker',
      group: 'AI Proxy',
      status: 'unconfigured',
      latencyMs: null,
      detail: 'VITE_AI_PROXY_URL is not configured',
    });
  }

  if (notesApiUrl) {
    tasks.push(
      Promise.all([
        probeJson(`${notesApiUrl}/health?details=true`, fetchImpl, now, timeoutMs, opts.signal),
        probeJson(`${notesApiUrl}/.well-known/oauth-protected-resource`, fetchImpl, now, timeoutMs, opts.signal),
        probeJson(`${notesApiUrl}/openapi.json`, fetchImpl, now, timeoutMs, opts.signal),
      ]).then(([health, oauthMeta, openapi]) => {
        const ok = health.ok && health.json?.ok === true;
        const vault = health.json?.vault === true;
        const subsystems = (health.json?.subsystems && typeof health.json.subsystems === 'object'
          ? health.json.subsystems
          : {}) as Record<string, unknown>;
        const version = typeof health.json?.version === 'string' ? `v${health.json.version}` : null;

        const out: SystemCheck[] = [
          {
            id: 'notes-api',
            label: 'Notes & Learning API',
            group: 'Notes & Learning API',
            status: !ok ? 'down' : vault ? 'operational' : 'degraded',
            latencyMs: health.latencyMs,
            detail: !ok
              ? health.error ?? `HTTP ${health.status}`
              : vault
                ? `Healthy${version ? ` (${version})` : ''}`
                : 'Reachable, but FIREBASE_SERVICE_ACCOUNT is not configured',
            url: notesApiUrl,
          },
          {
            id: 'notes-firestore',
            label: 'Vault / Firestore Bridge',
            group: 'Notes & Learning API',
            status: !ok ? 'down' : vault ? 'operational' : 'degraded',
            latencyMs: null,
            detail: !ok ? 'API unreachable' : vault ? 'Credentials configured · reads untested' : 'Service account missing (503 on /v1/*)',
          },
          {
            id: 'notes-mcp',
            label: 'Remote MCP (/mcp)',
            group: 'Notes & Learning API',
            status: !ok ? 'down' : subsystems.mcp === false ? 'degraded' : vault ? 'operational' : 'degraded',
            latencyMs: null,
            detail: !ok
              ? 'API unreachable'
              : vault
                ? 'Configured · run the signed-in check to test tools'
                : 'Waiting for vault credentials',
            url: `${notesApiUrl}/mcp`,
          },
          {
            id: 'notes-oauth',
            label: 'OAuth 2.1 Discovery',
            group: 'Notes & Learning API',
            status: oauthMeta.ok && oauthMeta.json?.resource
              ? subsystems.oauth === false
                ? 'degraded'
                : 'operational'
              : oauthMeta.status === 503
                ? 'degraded'
                : 'down',
            latencyMs: oauthMeta.latencyMs,
            detail: oauthMeta.ok && oauthMeta.json?.resource
              ? 'RFC 9728 / PKCE metadata available'
              : oauthMeta.error ?? `HTTP ${oauthMeta.status}`,
            url: `${notesApiUrl}/.well-known/oauth-protected-resource`,
          },
          {
            id: 'notes-openapi',
            label: 'OpenAPI 3.1 Spec',
            group: 'Notes & Learning API',
            status: openapi.ok && typeof openapi.json?.openapi === 'string' ? 'operational' : 'down',
            latencyMs: openapi.latencyMs,
            detail: openapi.ok && typeof openapi.json?.openapi === 'string'
              ? `OpenAPI ${openapi.json.openapi}`
              : openapi.error ?? `HTTP ${openapi.status}`,
            url: `${notesApiUrl}/openapi.json`,
          },
        ];
        return out;
      }),
    );
  } else {
    checks.push({
      id: 'notes-api',
      label: 'Notes & Learning API',
      group: 'Notes & Learning API',
      status: 'unconfigured',
      latencyMs: null,
      detail: 'VITE_NOTES_API_URL is not configured',
    });
  }

  const results = await Promise.all(tasks);
  for (const list of results) checks.push(...list);

  return {
    overall: summarizeOverallStatus(checks),
    checkedAt: new Date(now()).toISOString(),
    checks,
  };
}
