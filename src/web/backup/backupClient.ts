/**
 * Typed client for the proxy Worker's `/v1/backups` routes.
 * Shares transport and auth injection with `aiProxyClient` (no Firebase import).
 */
import { createProxyRequest, type AiProxyClientOptions, type AiProxyErrorCode, type ProxyRequest, type ProxyRequestInit } from '../../backend/web/aiProxyClient';
import { getWebIdToken } from '../../backend/web';

export type BackupTrigger = 'manual' | 'auto';

export interface BackupSummary {
  id: string;
  trigger: BackupTrigger;
  createdAt: string;
  sizeBytes: number;
  sha256: string;
  workspaceSha256: string;
  noteCount: number;
  folderCount: number;
  dataCount: number;
}

export interface BackupLock {
  holderId: string;
  trigger: BackupTrigger;
  startedAt: string;
  expiresAt: string;
}

export interface BackupStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastSha256: string | null;
  lastWorkspaceSha256: string | null;
  lastStatus: 'ok' | 'failed' | null;
  lastError: string | null;
}

export interface BackupListResponse {
  backups: BackupSummary[];
  status: BackupStatus;
  lock: BackupLock | null;
  retentionPolicy: { daily: number; weekly: number; monthly: number };
}

export type BackupErrorCode =
  | 'unauthorized'
  | 'backup_in_progress'
  | 'lock_lost'
  | 'checksum_mismatch'
  | 'too_large'
  | 'not_found'
  | 'backups_unavailable'
  | 'network_error'
  | 'aborted'
  | 'bad_response'
  | AiProxyErrorCode;

export function backupErrorMessage(code: BackupErrorCode, status?: number): string {
  switch (code) {
    case 'unauthorized':
      return 'Sign in to manage cloud backups.';
    case 'backup_in_progress':
      return 'A backup is already in progress. Please wait a moment and try again.';
    case 'lock_lost':
      return 'The backup lock expired before upload finished. Please try again.';
    case 'checksum_mismatch':
      return 'Backup upload verification failed. Please try again.';
    case 'too_large':
      return 'This backup exceeds the maximum allowed size.';
    case 'not_found':
      return 'That backup was not found.';
    case 'backups_unavailable':
      return 'Cloud backups are not configured on the server yet.';
    case 'network_error':
      return "Couldn't reach backup storage. Check your connection and try again.";
    case 'aborted':
      return 'Backup cancelled.';
    case 'bad_response':
      return 'Backup server returned an unexpected response.';
    default:
      return `Backup failed${status ? ` (${status})` : ''}. Please try again.`;
  }
}

export class BackupError extends Error {
  readonly code: BackupErrorCode;
  readonly status: number;
  readonly detail?: string;

  constructor(code: BackupErrorCode, status: number, detail?: string) {
    super(backupErrorMessage(code, status));
    this.name = 'BackupError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

function errorFromBody(status: number, body: unknown): BackupError {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const code =
    typeof b.error === 'string'
      ? b.error
      : status === 401
        ? 'unauthorized'
        : status === 404
          ? 'not_found'
          : `http_${status}`;
  return new BackupError(code, status, typeof b.detail === 'string' ? b.detail : undefined);
}

export interface BackupApi {
  list(): Promise<BackupListResponse>;
  acquireLock(holderId: string, trigger: BackupTrigger): Promise<BackupLock>;
  releaseLock(holderId: string): Promise<void>;
  upload(input: {
    bytes: Uint8Array;
    holderId: string;
    trigger: BackupTrigger;
    sha256: string;
    workspaceSha256: string;
    noteCount: number;
    folderCount: number;
    dataCount: number;
  }): Promise<{ backup: BackupSummary; prunedCount: number }>;
  download(id: string): Promise<{ bytes: Uint8Array; sha256: string | null }>;
  remove(id: string): Promise<void>;
  reportFailure(input: { holderId?: string; trigger: BackupTrigger; error: string }): Promise<void>;
}

export class BackupClient implements BackupApi {
  private readonly request: ProxyRequest;

  constructor(options: AiProxyClientOptions) {
    this.request = createProxyRequest(options);
  }

  private call(path: string, init: ProxyRequestInit): Promise<Response> {
    return this.request(path, {
      ...init,
      errorFromBody,
      makeError: (code, status, detail) => new BackupError(code, status, detail),
    });
  }

  private async jsonOf<T>(res: Response): Promise<T> {
    const body = (await res.json().catch(() => null)) as T | null;
    if (!body || typeof body !== 'object') throw new BackupError('bad_response', res.status);
    return body;
  }

  async list(): Promise<BackupListResponse> {
    const res = await this.call('/v1/backups', { method: 'GET' });
    return this.jsonOf<BackupListResponse>(res);
  }

  async acquireLock(holderId: string, trigger: BackupTrigger): Promise<BackupLock> {
    const res = await this.call('/v1/backups/lock', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ holderId, trigger }),
    });
    const data = await this.jsonOf<{ lock: BackupLock }>(res);
    return data.lock;
  }

  async releaseLock(holderId: string): Promise<void> {
    await this.call(`/v1/backups/lock?holderId=${encodeURIComponent(holderId)}`, { method: 'DELETE' });
  }

  async upload(input: {
    bytes: Uint8Array;
    holderId: string;
    trigger: BackupTrigger;
    sha256: string;
    workspaceSha256: string;
    noteCount: number;
    folderCount: number;
    dataCount: number;
  }): Promise<{ backup: BackupSummary; prunedCount: number }> {
    const res = await this.call('/v1/backups', {
      method: 'POST',
      headers: {
        'content-type': 'application/zip',
        'x-backup-holder': input.holderId,
        'x-backup-trigger': input.trigger,
        'x-backup-sha256': input.sha256,
        'x-backup-workspace-sha256': input.workspaceSha256,
        'x-backup-notes': String(input.noteCount),
        'x-backup-folders': String(input.folderCount),
        'x-backup-data': String(input.dataCount),
      },
      body: input.bytes as BodyInit,
    });
    return this.jsonOf<{ backup: BackupSummary; prunedCount: number }>(res);
  }

  async download(id: string): Promise<{ bytes: Uint8Array; sha256: string | null }> {
    const res = await this.call(`/v1/backups/${encodeURIComponent(id)}`, { method: 'GET' });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { bytes, sha256: res.headers.get('x-backup-sha256') };
  }

  async remove(id: string): Promise<void> {
    await this.call(`/v1/backups/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async reportFailure(input: { holderId?: string; trigger: BackupTrigger; error: string }): Promise<void> {
    await this.call('/v1/backups/failure', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
}

let cachedClient: BackupClient | null = null;

export function getBackupClient(): BackupClient | null {
  const baseUrl = import.meta.env?.VITE_AI_PROXY_URL?.trim();
  if (!baseUrl) return null;
  cachedClient ??= new BackupClient({ baseUrl, getIdToken: getWebIdToken });
  return cachedClient;
}

let backupAlert = false;
const backupAlertListeners = new Set<(value: boolean) => void>();

export function getBackupAlert(): boolean {
  return backupAlert;
}

export function setBackupAlert(value: boolean): void {
  if (backupAlert === value) return;
  backupAlert = value;
  for (const listener of [...backupAlertListeners]) listener(value);
}

export function subscribeBackupAlert(listener: (value: boolean) => void): () => void {
  backupAlertListeners.add(listener);
  return () => {
    backupAlertListeners.delete(listener);
  };
}
