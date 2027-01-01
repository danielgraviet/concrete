/**
 * Orchestrates manual and client-triggered daily backups:
 *   1. Acquires a server-side lease lock (so concurrent tabs/runs don't collide).
 *   2. Flushes pending local writes so the snapshot is up to date.
 *   3. Exports the workspace and builds a checksummed ZIP archive.
 *   4. Skips upload for automatic backups when `workspaceSha256` is unchanged.
 *   5. Uploads the ZIP to R2 via the Worker (which verifies SHA-256 & prunes via GFS).
 *   6. On any error, reports failure loudly (UI + server log) and releases the lock.
 */
import { strFromU8 } from 'fflate';
import type { WebAccount } from '../../backend/web/session';
import {
  buildBackupZip,
  extractBackupEntries,
  formatBackupFilename,
  gunzipBytesWeb,
  gzipBytesWeb,
  sha256HexBytes,
} from './archive';
import { BackupError, type BackupApi, type BackupSummary, type BackupTrigger } from './backupClient';

export const AUTO_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type BackupPhase = 'locking' | 'flushing' | 'reading' | 'compressing' | 'uploading' | 'done';

export interface BackupProgress {
  phase: BackupPhase;
  percent: number;
  label: string;
}

export type RunBackupResult =
  | { status: 'created'; backup: BackupSummary; prunedCount: number; workspaceSha256: string }
  | { status: 'skipped'; reason: 'locked' | 'unchanged' | 'not_due' | 'no_account' };

export interface RunCloudBackupOptions {
  account: Pick<WebAccount, 'repo' | 'user' | 'flush'>;
  client: BackupApi;
  trigger: BackupTrigger;
  lastWorkspaceSha256?: string | null;
  onProgress?: (progress: BackupProgress) => void;
  makeHolderId?: () => string;
  now?: () => Date;
  logError?: (message: string, err: unknown) => void;
}

function makeUuid(): string {
  return globalThis.crypto.randomUUID();
}

export async function runCloudBackup(options: RunCloudBackupOptions): Promise<RunBackupResult> {
  const { account, client, trigger, onProgress, lastWorkspaceSha256 } = options;
  const uid = account.user?.uid;
  if (!uid) return { status: 'skipped', reason: 'no_account' };

  const holderId = (options.makeHolderId ?? makeUuid)();
  const logError = options.logError ?? ((msg, err) => console.error(`[backup] ${msg}`, err));
  let lockHeld = false;

  try {
    onProgress?.({ phase: 'locking', percent: 10, label: 'Acquiring backup lock…' });
    try {
      await client.acquireLock(holderId, trigger);
      lockHeld = true;
    } catch (err) {
      if (err instanceof BackupError && err.code === 'backup_in_progress') {
        if (trigger === 'auto') return { status: 'skipped', reason: 'locked' };
        throw err;
      }
      throw err;
    }

    onProgress?.({ phase: 'flushing', percent: 25, label: 'Flushing pending changes…' });
    await account.flush();

    onProgress?.({ phase: 'reading', percent: 45, label: 'Reading vault snapshot…' });
    const exported = await account.repo.exportWorkspace(uid);

    onProgress?.({ phase: 'compressing', percent: 60, label: 'Hashing files…' });
    const createdAt = (options.now?.() ?? new Date()).toISOString();

    // v2 CAS incremental path: only upload new/changed blobs, then commit manifest.
    if (client.findMissingBlobs && client.uploadBlob && client.commitCasBackup) {
      const { manifest, rawByHash } = await extractBackupEntries(exported, { createdAt, schemaVersion: 2 });

      if (trigger === 'auto' && lastWorkspaceSha256 && manifest.workspaceSha256 === lastWorkspaceSha256) {
        await client.releaseLock(holderId).catch(() => {});
        lockHeld = false;
        onProgress?.({ phase: 'done', percent: 100, label: 'Up to date' });
        return { status: 'skipped', reason: 'unchanged' };
      }

      const missing = await client.findMissingBlobs([...rawByHash.keys()]);
      for (let i = 0; i < missing.length; i++) {
        const sha256 = missing[i];
        const raw = rawByHash.get(sha256)!;
        const packed = await gzipBytesWeb(raw);
        const pct = 65 + Math.round(((i + 1) / Math.max(1, missing.length)) * 20);
        onProgress?.({
          phase: 'uploading',
          percent: pct,
          label: `Uploading ${i + 1} of ${missing.length} changed file${missing.length === 1 ? '' : 's'}…`,
        });
        await client.uploadBlob({ sha256, bytes: packed.bytes, encoding: packed.encoding, holderId });
      }

      onProgress?.({ phase: 'uploading', percent: 92, label: 'Committing snapshot manifest…' });
      const committed = await client.commitCasBackup({ holderId, trigger, manifest });
      lockHeld = false;
      onProgress?.({ phase: 'done', percent: 100, label: 'Backup complete' });
      return {
        status: 'created',
        backup: committed.backup,
        prunedCount: committed.prunedCount,
        workspaceSha256: manifest.workspaceSha256,
      };
    }

    // Legacy v1 full-ZIP fallback when a fake/older BackupApi has no v2 methods.
    const built = await buildBackupZip(exported, { createdAt });

    if (trigger === 'auto' && lastWorkspaceSha256 && built.manifest.workspaceSha256 === lastWorkspaceSha256) {
      await client.releaseLock(holderId).catch(() => {});
      lockHeld = false;
      onProgress?.({ phase: 'done', percent: 100, label: 'Up to date' });
      return { status: 'skipped', reason: 'unchanged' };
    }

    onProgress?.({ phase: 'uploading', percent: 85, label: 'Uploading snapshot…' });
    const uploaded = await client.upload({
      bytes: built.bytes,
      holderId,
      trigger,
      sha256: built.zipSha256,
      workspaceSha256: built.manifest.workspaceSha256,
      noteCount: built.manifest.counts.notes,
      folderCount: built.manifest.counts.folders,
      dataCount: built.manifest.counts.data,
    });
    lockHeld = false;

    onProgress?.({ phase: 'done', percent: 100, label: 'Backup complete' });
    return {
      status: 'created',
      backup: uploaded.backup,
      prunedCount: uploaded.prunedCount,
      workspaceSha256: built.manifest.workspaceSha256,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logError(`${trigger} backup failed: ${message}`, err);
    if (lockHeld) {
      await client.reportFailure({ holderId, trigger, error: message }).catch(() => {});
      await client.releaseLock(holderId).catch(() => {});
    } else if (err instanceof BackupError && err.code !== 'backup_in_progress') {
      await client.reportFailure({ trigger, error: message }).catch(() => {});
    }
    throw err;
  }
}

/**
 * Checks backup metadata first (1 D1 read, 0 Firestore reads) and only runs an
 * automatic snapshot when none succeeded in the last 24 hours.
 */
export async function maybeRunAutoBackup(options: {
  account: Pick<WebAccount, 'repo' | 'user' | 'flush'>;
  client: BackupApi;
  intervalMs?: number;
  now?: () => Date;
  logError?: (message: string, err: unknown) => void;
}): Promise<RunBackupResult> {
  if (!options.account.user?.uid) return { status: 'skipped', reason: 'no_account' };
  const now = options.now?.() ?? new Date();
  const intervalMs = options.intervalMs ?? AUTO_BACKUP_INTERVAL_MS;

  const listing = await options.client.list();
  if (listing.lock) return { status: 'skipped', reason: 'locked' };
  if (listing.status.lastSuccessAt) {
    const elapsed = now.getTime() - new Date(listing.status.lastSuccessAt).getTime();
    if (Number.isFinite(elapsed) && elapsed < intervalMs) {
      return { status: 'skipped', reason: 'not_due' };
    }
  }

  return runCloudBackup({
    account: options.account,
    client: options.client,
    trigger: 'auto',
    lastWorkspaceSha256: listing.status.lastWorkspaceSha256,
    now: options.now,
    logError: options.logError,
  });
}

/**
 * Downloads either a v1 ZIP snapshot or a v2 CAS snapshot (verifying every blob's
 * SHA-256 and assembling a lossless v1-compatible ZIP archive client-side).
 */
export async function downloadBackupArchive(client: BackupApi, backup: BackupSummary): Promise<Uint8Array> {
  if (backup.format !== 'cas') {
    const { bytes } = await client.download(backup.id);
    return bytes;
  }
  if (!client.getCasManifest || !client.downloadBlob) {
    throw new Error('This client does not support downloading v2 backups.');
  }
  const manifest = await client.getCasManifest(backup.id);
  const uniqueHashes = [...new Set(manifest.entries.map((e) => e.sha256))];
  const textByHash = new Map<string, string>();

  for (const sha256 of uniqueHashes) {
    const blob = await client.downloadBlob(sha256);
    const raw = blob.encoding === 'gzip' ? await gunzipBytesWeb(blob.bytes) : blob.bytes;
    const actualSha = await sha256HexBytes(raw);
    if (actualSha !== sha256) {
      throw new Error(`Checksum mismatch while downloading backup blob ${sha256.slice(0, 8)}.`);
    }
    textByHash.set(sha256, strFromU8(raw));
  }

  const notes = manifest.entries
    .filter((e) => e.kind === 'note')
    .map((e) => ({ path: e.sourcePath, body: textByHash.get(e.sha256)! }));
  const data = manifest.entries
    .filter((e) => e.kind === 'data')
    .map((e) => ({ key: e.sourcePath, text: textByHash.get(e.sha256)! }));

  const built = await buildBackupZip({ notes, folders: manifest.folders, data }, { createdAt: manifest.createdAt });
  return built.bytes;
}

/** Builds a ZIP locally from the current workspace and triggers a browser download. */
export async function downloadWorkspaceZip(
  account: Pick<WebAccount, 'repo' | 'user' | 'flush'>,
  onProgress?: (progress: BackupProgress) => void,
): Promise<{ filename: string; sizeBytes: number }> {
  const uid = account.user?.uid;
  if (!uid) throw new Error('Sign in to download a backup.');
  onProgress?.({ phase: 'flushing', percent: 25, label: 'Flushing pending changes…' });
  await account.flush();
  onProgress?.({ phase: 'reading', percent: 55, label: 'Reading vault snapshot…' });
  const exported = await account.repo.exportWorkspace(uid);
  onProgress?.({ phase: 'compressing', percent: 85, label: 'Compressing archive…' });
  const built = await buildBackupZip(exported);
  const filename = formatBackupFilename(built.manifest.createdAt);
  triggerBrowserDownload(built.bytes, filename);
  onProgress?.({ phase: 'done', percent: 100, label: 'Download started' });
  return { filename, sizeBytes: built.bytes.byteLength };
}

export function triggerBrowserDownload(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: 'application/zip' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
