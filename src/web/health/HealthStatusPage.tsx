import { useCallback, useEffect, useMemo, useState } from 'react';
import type { WebSession } from '../../backend/web/session';
import {
  runHealthChecks,
  type CheckGroup,
  type HealthReport,
  type SystemCheck,
  type SystemStatus,
} from './checks';
import './health.css';

const STATUS_LABEL: Record<SystemStatus, string> = {
  operational: 'Operational',
  degraded: 'Degraded',
  down: 'Outage',
  unconfigured: 'Not configured',
};

const OVERALL_HEADLINE: Record<HealthReport['overall'], string> = {
  operational: 'All configured systems operational',
  degraded: 'Partial degradation detected',
  down: 'System outage detected',
};

const GROUP_ORDER: CheckGroup[] = ['Core', 'AI Proxy', 'Notes & Learning API'];
const AUTO_REFRESH_MS = 30_000;

export function HealthStatusPage({ session }: { session: WebSession }) {
  const [report, setReport] = useState<HealthReport | null>(null);
  const [checking, setChecking] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);

  const aiProxyUrl = import.meta.env?.VITE_AI_PROXY_URL?.trim() || undefined;
  const notesApiUrl = import.meta.env?.VITE_NOTES_API_URL?.trim() || undefined;

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setChecking(true);
      try {
        const next = await runHealthChecks({
          mode: session.mode,
          aiProxyUrl,
          notesApiUrl,
          online: typeof navigator === 'undefined' ? true : navigator.onLine,
          signal,
        });
        if (!signal?.aborted) setReport(next);
      } finally {
        if (!signal?.aborted) setChecking(false);
      }
    },
    [session.mode, aiProxyUrl, notesApiUrl],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    if (!autoRefresh) return undefined;
    const id = window.setInterval(() => {
      void refresh();
    }, AUTO_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [autoRefresh, refresh]);

  const grouped = useMemo(() => {
    const map = new Map<CheckGroup, SystemCheck[]>();
    for (const group of GROUP_ORDER) map.set(group, []);
    for (const check of report?.checks ?? []) {
      const list = map.get(check.group) ?? [];
      list.push(check);
      map.set(check.group, list);
    }
    return GROUP_ORDER.map((group) => ({ group, items: map.get(group) ?? [] })).filter((g) => g.items.length > 0);
  }, [report]);

  return (
    <main className="health-page">
      <div className="health-container">
        <header className="health-header">
          <div className="health-brand">
            <div>
              <h1>Concrete System Status</h1>
              <p>Live checks for the web app, AI proxy, Notes API, MCP, and OAuth endpoints.</p>
            </div>
          </div>
          <a className="health-back" href="/">
            Back to Concrete
          </a>
        </header>

        <section className="health-banner" data-status={report?.overall ?? 'unconfigured'}>
          <div>
            <div className="health-banner-title">
              <span className="health-dot" data-status={report?.overall ?? 'unconfigured'} aria-hidden="true" />
              <span>{report ? OVERALL_HEADLINE[report.overall] : 'Checking systems…'}</span>
            </div>
            <div className="health-banner-meta">
              {report
                ? `Last checked ${new Date(report.checkedAt).toLocaleTimeString()}${checking ? ' · refreshing…' : ''}`
                : 'Probing configured endpoints…'}
            </div>
          </div>
          <div className="health-controls">
            <label className="health-toggle">
              <input
                type="checkbox"
                checked={autoRefresh}
                onChange={(e) => setAutoRefresh(e.target.checked)}
              />
              Auto-refresh (30s)
            </label>
            <button className="health-btn" type="button" onClick={() => void refresh()} disabled={checking}>
              {checking ? 'Checking…' : 'Refresh'}
            </button>
          </div>
        </section>

        {grouped.map(({ group, items }) => (
          <section key={group} className="health-group" aria-label={group}>
            <h2 className="health-group-title">{group}</h2>
            {items.map((item) => (
              <div key={item.id} className="health-row">
                <div className="health-row-main">
                  <div className="health-row-label">{item.label}</div>
                  <div className="health-row-detail">{item.detail}</div>
                  {item.url && <div className="health-row-url">{item.url}</div>}
                </div>
                <div className="health-row-right">
                  {item.latencyMs !== null && <span className="health-latency">{item.latencyMs} ms</span>}
                  <span className="health-pill" data-status={item.status}>
                    <span className="health-dot" data-status={item.status} aria-hidden="true" />
                    {STATUS_LABEL[item.status]}
                  </span>
                </div>
              </div>
            ))}
          </section>
        ))}
      </div>
    </main>
  );
}
