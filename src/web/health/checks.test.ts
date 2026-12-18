import { describe, expect, it } from 'vitest';
import { isHealthRoute } from './route';
import { runHealthChecks, summarizeOverallStatus } from './checks';

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('isHealthRoute', () => {
  it('matches /health and /health/ only', () => {
    expect(isHealthRoute('/health')).toBe(true);
    expect(isHealthRoute('/health/')).toBe(true);
    expect(isHealthRoute('/health/details')).toBe(false);
    expect(isHealthRoute('/s/abc')).toBe(false);
    expect(isHealthRoute('/')).toBe(false);
  });
});

describe('summarizeOverallStatus', () => {
  it('ignores unconfigured checks and rolls up degraded/down correctly', () => {
    expect(summarizeOverallStatus([
      { id: 'a', label: 'A', group: 'Core', status: 'operational', latencyMs: null, detail: '' },
      { id: 'b', label: 'B', group: 'AI Proxy', status: 'unconfigured', latencyMs: null, detail: '' },
    ])).toBe('operational');
    expect(summarizeOverallStatus([
      { id: 'a', label: 'A', group: 'Core', status: 'operational', latencyMs: null, detail: '' },
      { id: 'b', label: 'B', group: 'AI Proxy', status: 'down', latencyMs: 10, detail: '' },
    ])).toBe('degraded');
    expect(summarizeOverallStatus([
      { id: 'a', label: 'A', group: 'Core', status: 'down', latencyMs: null, detail: '' },
      { id: 'b', label: 'B', group: 'AI Proxy', status: 'down', latencyMs: 10, detail: '' },
    ])).toBe('down');
  });
});

describe('runHealthChecks', () => {
  it('reports operational when all configured services are healthy', async () => {
    let t = 1000;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      t += 12;
      if (url === 'https://ai.example/health') return jsonRes({ ok: true });
      if (url === 'https://notes.example/health?details=true') {
        return jsonRes({
          ok: true,
          vault: true,
          version: '0.2.0',
          subsystems: { firestore: true, tokens: true, oauth: true, mcp: true, openapi: true },
        });
      }
      if (url === 'https://notes.example/.well-known/oauth-protected-resource') {
        return jsonRes({ resource: 'https://notes.example/mcp', authorization_servers: ['https://notes.example'] });
      }
      if (url === 'https://notes.example/openapi.json') {
        return jsonRes({ openapi: '3.1.0' });
      }
      return jsonRes({ error: 'unexpected' }, 404);
    }) as typeof fetch;

    const report = await runHealthChecks({
      mode: 'firebase',
      aiProxyUrl: 'https://ai.example/',
      notesApiUrl: 'https://notes.example/',
      online: true,
      fetchImpl,
      now: () => t,
    });

    expect(report.overall).toBe('operational');
    expect(report.checks.every((c) => c.status === 'operational')).toBe(true);
    expect(report.checks.find((c) => c.id === 'notes-api')?.detail).toContain('v0.2.0');
    expect(report.checks.find((c) => c.id === 'notes-openapi')?.detail).toBe('OpenAPI 3.1.0');
    expect(report.checks.find((c) => c.id === 'ai-proxy')?.latencyMs).toBeGreaterThan(0);
  });

  it('reports degraded when vault credentials are missing and handles network failures', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://ai.example')) throw new Error('ECONNREFUSED');
      if (url.endsWith('/health?details=true')) {
        return jsonRes({
          ok: true,
          vault: false,
          subsystems: { firestore: false, tokens: false, oauth: false, mcp: false, openapi: true },
        });
      }
      if (url.includes('oauth-protected-resource')) return jsonRes({ error: 'oauth_unavailable' }, 503);
      return jsonRes({ openapi: '3.1.0' });
    }) as typeof fetch;

    const report = await runHealthChecks({
      mode: 'firebase',
      aiProxyUrl: 'https://ai.example',
      notesApiUrl: 'https://notes.example',
      fetchImpl,
    });

    expect(report.overall).toBe('degraded');
    expect(report.checks.find((c) => c.id === 'ai-proxy')?.status).toBe('down');
    expect(report.checks.find((c) => c.id === 'notes-api')?.status).toBe('degraded');
    expect(report.checks.find((c) => c.id === 'notes-firestore')?.status).toBe('degraded');
    expect(report.checks.find((c) => c.id === 'notes-oauth')?.status).toBe('degraded');
    expect(report.checks.find((c) => c.id === 'notes-openapi')?.status).toBe('operational');
  });

  it('marks optional services unconfigured when URLs and Firebase are unset', async () => {
    const report = await runHealthChecks({ mode: 'demo', online: true });
    expect(report.overall).toBe('operational');
    expect(report.checks.find((c) => c.id === 'cloud-auth')?.status).toBe('unconfigured');
    expect(report.checks.find((c) => c.id === 'ai-proxy')?.status).toBe('unconfigured');
    expect(report.checks.find((c) => c.id === 'notes-api')?.status).toBe('unconfigured');
  });
});
