import { useEffect, useMemo, useState } from 'react';
import {
  CheckIcon,
  CopyIcon,
  Cross2Icon,
  ExclamationTriangleIcon,
  MagnifyingGlassIcon,
  ReloadIcon,
} from '@radix-ui/react-icons';
import { getAiProxyClient } from '../backend/web';
import type { UserMetrics } from '../backend/web/aiProxyClient';
import './metrics.css';

export function useMetricsAccess() {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void getAiProxyClient()?.canViewMetrics(controller.signal).then(value => {
      if (!controller.signal.aborted) setAllowed(value);
    }).catch(() => {});
    return () => controller.abort();
  }, []);
  return allowed;
}

type MetricsUser = UserMetrics['users'][number];
type FilterId = 'all' | 'active' | 'idle' | 'historical';
type SortKey = 'account' | 'requests' | 'cost' | 'lifetime' | 'bytes' | 'joined' | 'login';

const dollarsCompact = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const dollarsPrecise = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 5,
});
const countFmt = new Intl.NumberFormat('en-US');
const dateFmt = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

function formatCost(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return dollarsCompact.format(0);
  return cost < 0.01 ? dollarsPrecise.format(cost) : dollarsCompact.format(cost);
}

function formatStorage(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function formatDate(ms: number): string {
  return ms ? dateFmt.format(ms) : '—';
}

function accountInitials(user: MetricsUser): string {
  const source = user.name?.trim() || user.email?.trim() || user.uid;
  if (!source) return '?';
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

function accountSortValue(user: MetricsUser): string {
  return (user.name || user.email || user.uid).toLowerCase();
}

const COLUMNS: Array<{ key: SortKey; label: string; numeric?: boolean }> = [
  { key: 'account', label: 'Account' },
  { key: 'requests', label: 'Requests', numeric: true },
  { key: 'cost', label: 'Spend', numeric: true },
  { key: 'lifetime', label: 'All-time', numeric: true },
  { key: 'bytes', label: 'Storage', numeric: true },
  { key: 'joined', label: 'Joined', numeric: true },
  { key: 'login', label: 'Last sign-in', numeric: true },
];

export function MetricsPanel() {
  const [data, setData] = useState<UserMetrics>();
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<FilterId>('all');
  const [sortKey, setSortKey] = useState<SortKey>('requests');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [copiedUid, setCopiedUid] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setLoading(true);
    void getAiProxyClient()?.getMetrics(controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    if (!copiedUid) return undefined;
    const timer = window.setTimeout(() => setCopiedUid(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copiedUid]);

  const users = data?.users ?? [];
  const summary = useMemo(() => {
    const accounts = data?.registered ?? users.length;
    const activeUsers = users.filter(u => u.requests > 0).length;
    const totalRequests = users.reduce((sum, u) => sum + u.requests, 0);
    const lifetimeRequests = users.reduce((sum, u) => sum + u.lifetime, 0);
    const totalCost = users.reduce((sum, u) => sum + u.cost, 0);
    const historicalCount = users.filter(u => u.historical).length;
    const activePct = accounts > 0 ? Math.round((activeUsers / accounts) * 100) : 0;
    const avgCost = activeUsers > 0 ? totalCost / activeUsers : 0;
    return {
      accounts,
      activeUsers,
      totalRequests,
      lifetimeRequests,
      totalCost,
      historicalCount,
      activePct,
      avgCost,
    };
  }, [data, users]);

  const rows = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    const filtered = users.filter(u => {
      if (filter === 'active' && u.requests <= 0) return false;
      if (filter === 'idle' && u.requests > 0) return false;
      if (filter === 'historical' && !u.historical) return false;
      if (!trimmed) return true;
      return [u.name, u.email, u.uid].some(value => value?.toLowerCase().includes(trimmed));
    });

    const mult = sortDir === 'asc' ? 1 : -1;
    return filtered.sort((a, b) => {
      if (sortKey === 'account') {
        return accountSortValue(a).localeCompare(accountSortValue(b)) * mult;
      }
      const diff = (a[sortKey] - b[sortKey]) * mult;
      if (diff !== 0) return diff;
      return b.login - a.login;
    });
  }, [users, query, filter, sortKey, sortDir]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir(dir => (dir === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'account' ? 'asc' : 'desc');
    }
  };

  const copyUid = (uid: string) => {
    void navigator.clipboard?.writeText(uid).then(() => setCopiedUid(uid)).catch(() => {});
  };

  const clearFilters = () => {
    setQuery('');
    setFilter('all');
  };

  const subtitle = data
    ? `AI usage for ${data.period} (UTC) · Concrete proxy only`
    : 'Accounts, AI requests, spend, and storage';

  const filterOptions: Array<{ id: FilterId; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'active', label: 'Active' },
    { id: 'idle', label: 'No usage' },
    ...(summary.historicalCount > 0 ? [{ id: 'historical' as const, label: 'Outside dir' }] : []),
  ];

  return (
    <div className="um-page">
      <header className="um-header">
        <div className="um-header-copy">
          <h1>User metrics</h1>
          <p>{subtitle}</p>
        </div>
        <button
          type="button"
          className="um-refresh-btn"
          disabled={loading}
          aria-label="Refresh metrics"
          onClick={() => setRefresh(n => n + 1)}
        >
          <ReloadIcon className={loading ? 'um-spin' : undefined} width={13} height={13} />
          <span>{loading ? 'Refreshing…' : 'Refresh'}</span>
        </button>
      </header>

      <div className="um-body">
        {failed && !data ? (
          <div className="um-card um-state-card" role="alert">
            <ExclamationTriangleIcon width={20} height={20} />
            <strong>Couldn’t load user metrics</strong>
            <p>Check your connection or owner access and try again.</p>
            <button
              type="button"
              className="um-refresh-btn"
              onClick={() => setRefresh(n => n + 1)}
            >
              Try again
            </button>
          </div>
        ) : !data ? (
          <>
            <div className="um-tiles" role="status" aria-label="Loading accounts">
              {[0, 1, 2, 3].map(idx => (
                <div key={idx} className="um-tile um-tile-skel" aria-hidden />
              ))}
            </div>
            <div className="um-card um-state-card">
              <ReloadIcon className="um-spin" width={16} height={16} />
              <p>Loading accounts…</p>
            </div>
          </>
        ) : (
          <>
            {failed && (
              <div className="um-banner" role="alert">
                <ExclamationTriangleIcon width={15} height={15} />
                <span>Couldn’t refresh right now. Showing the last loaded snapshot.</span>
              </div>
            )}

            {data.registered === null && (
              <div className="um-banner" role="status">
                <ExclamationTriangleIcon width={15} height={15} />
                <span>Firebase directory unavailable. Only IDs with recorded AI or storage usage are shown.</span>
              </div>
            )}

            <section className="um-tiles" aria-label="Summary">
              <div className="um-tile">
                <small>{data.registered === null ? 'Recorded IDs' : 'Accounts'}</small>
                <strong>{countFmt.format(summary.accounts)}</strong>
                <span className="um-tile-note">
                  {data.registered === null
                    ? 'From usage logs'
                    : summary.historicalCount > 0
                      ? `${countFmt.format(summary.historicalCount)} outside directory`
                      : 'All in directory'}
                </span>
              </div>
              <div className="um-tile">
                <small>AI users</small>
                <strong>{countFmt.format(summary.activeUsers)}</strong>
                <span className="um-tile-note">
                  {summary.activePct}% active in {data.period}
                </span>
              </div>
              <div className="um-tile">
                <small>Requests</small>
                <strong>{countFmt.format(summary.totalRequests)}</strong>
                <span className="um-tile-note">
                  {countFmt.format(summary.lifetimeRequests)} all-time
                </span>
              </div>
              <div className="um-tile">
                <small>Reported spend</small>
                <strong>{formatCost(summary.totalCost)}</strong>
                <span className="um-tile-note">
                  {summary.activeUsers > 0 ? `${formatCost(summary.avgCost)} avg / active user` : 'No active spend'}
                </span>
              </div>
            </section>

            <section className="um-card" aria-label="Accounts">
              <div className="um-toolbar">
                <div className="um-toolbar-left">
                  <div className="um-search">
                    <MagnifyingGlassIcon width={14} height={14} />
                    <input
                      type="text"
                      aria-label="Search users"
                      placeholder="Search name, email, or UID"
                      value={query}
                      onChange={event => setQuery(event.target.value)}
                    />
                    {query && (
                      <button
                        type="button"
                        className="um-search-clear"
                        aria-label="Clear search"
                        onClick={() => setQuery('')}
                      >
                        <Cross2Icon width={12} height={12} />
                      </button>
                    )}
                  </div>

                  <div className="um-filters" role="radiogroup" aria-label="Filter accounts">
                    {filterOptions.map(option => (
                      <button
                        key={option.id}
                        type="button"
                        role="radio"
                        aria-checked={filter === option.id}
                        className={filter === option.id ? 'selected' : undefined}
                        onClick={() => setFilter(option.id)}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>

                <span className="um-count">
                  {rows.length === users.length
                    ? `${countFmt.format(users.length)} ${users.length === 1 ? 'account' : 'accounts'}`
                    : `Showing ${countFmt.format(rows.length)} of ${countFmt.format(users.length)}`}
                </span>
              </div>

              <div className="um-table-wrap">
                <table className="um-table">
                  <thead>
                    <tr>
                      {COLUMNS.map(col => {
                        const active = sortKey === col.key;
                        return (
                          <th
                            key={col.key}
                            className={col.numeric ? 'um-num' : undefined}
                            aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                          >
                            <button
                              type="button"
                              className={`um-sort-btn${active ? ' active' : ''}`}
                              onClick={() => toggleSort(col.key)}
                            >
                              <span>{col.label}</span>
                              {active && (
                                <span className="um-sort-arrow" aria-hidden>
                                  {sortDir === 'asc' ? '↑' : '↓'}
                                </span>
                              )}
                            </button>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.length === 0 ? (
                      <tr>
                        <td colSpan={COLUMNS.length} className="um-empty-row">
                          No matching accounts.{' '}
                          {(query || filter !== 'all') && (
                            <button type="button" className="um-link-btn" onClick={clearFilters}>
                              Clear filters
                            </button>
                          )}
                        </td>
                      </tr>
                    ) : (
                      rows.map(u => {
                        const primaryLabel = u.name?.trim() || u.email?.trim() || u.uid;
                        const secondaryEmail = u.name?.trim() && u.email?.trim() ? u.email.trim() : null;
                        const copied = copiedUid === u.uid;
                        return (
                          <tr key={u.uid}>
                            <th>
                              <div className="um-account">
                                <span className="um-avatar" aria-hidden>
                                  {accountInitials(u)}
                                </span>
                                <div className="um-account-copy">
                                  <div className="um-account-title">
                                    <span className="um-account-name" title={primaryLabel}>
                                      {primaryLabel}
                                    </span>
                                    {u.historical && (
                                      <span className="um-badge">Outside dir</span>
                                    )}
                                  </div>
                                  {secondaryEmail && (
                                    <span className="um-account-email" title={secondaryEmail}>
                                      {secondaryEmail}
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    className="um-uid-btn"
                                    title={copied ? 'Copied UID' : 'Click to copy UID'}
                                    onClick={() => copyUid(u.uid)}
                                  >
                                    <span>{copied ? 'Copied UID' : u.uid}</span>
                                    {copied ? (
                                      <CheckIcon width={10} height={10} />
                                    ) : (
                                      <CopyIcon width={10} height={10} />
                                    )}
                                  </button>
                                </div>
                              </div>
                            </th>
                            <td className={`um-num${u.requests === 0 ? ' um-dim' : ''}`}>
                              {countFmt.format(u.requests)}
                            </td>
                            <td className={`um-num${u.cost <= 0 ? ' um-dim' : ''}`}>
                              {formatCost(u.cost)}
                            </td>
                            <td className={`um-num${u.lifetime === 0 ? ' um-dim' : ''}`}>
                              {countFmt.format(u.lifetime)}
                            </td>
                            <td className={`um-num${u.bytes <= 0 ? ' um-dim' : ''}`}>
                              {formatStorage(u.bytes)}
                            </td>
                            <td className={`um-num${!u.joined ? ' um-dim' : ''}`}>
                              {formatDate(u.joined)}
                            </td>
                            <td className={`um-num${!u.login ? ' um-dim' : ''}`}>
                              {formatDate(u.login)}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
