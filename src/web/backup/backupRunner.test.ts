import { describe, expect, it, vi } from 'vitest';
import { InMemoryCloudRepository } from '../../backend/cloud/memory/InMemoryCloudRepository';
import { parseBackupZip, type BackupManifest } from './archive';
import { BackupError, type BackupApi, type BackupListResponse, type BackupSummary } from './backupClient';
import { AUTO_BACKUP_INTERVAL_MS, downloadBackupArchive, maybeRunAutoBackup, runCloudBackup } from './backupRunner';

function makeFakeApi(overrides: Partial<BackupApi> = {}): BackupApi & {
  uploaded: Array<{ trigger: string; sha256: string; workspaceSha256: string }>;
  failures: Array<{ holderId?: string; trigger: string; error: string }>;
  released: string[];
} {
  const uploaded: Array<{ trigger: string; sha256: string; workspaceSha256: string }> = [];
  const failures: Array<{ holderId?: string; trigger: string; error: string }> = [];
  const released: string[] = [];

  const emptyList: BackupListResponse = {
    backups: [],
    status: {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastSha256: null,
      lastWorkspaceSha256: null,
      lastStatus: null,
      lastError: null,
    },
    lock: null,
    retentionPolicy: { daily: 7, weekly: 4, monthly: 3 },
  };

  return {
    uploaded,
    failures,
    released,
    list: async () => emptyList,
    acquireLock: async (holderId, trigger) => ({
      holderId,
      trigger,
      startedAt: '2026-12-31T12:00:00.000Z',
      expiresAt: '2026-12-31T12:02:00.000Z',
    }),
    releaseLock: async (holderId) => {
      released.push(holderId);
    },
    upload: async (input) => {
      uploaded.push({
        trigger: input.trigger,
        sha256: input.sha256,
        workspaceSha256: input.workspaceSha256,
      });
      const backup: BackupSummary = {
        id: 'bk_20261231120000_abcd1234',
        trigger: input.trigger,
        createdAt: '2026-12-31T12:00:00.000Z',
        sizeBytes: input.bytes.byteLength,
        sha256: input.sha256,
        workspaceSha256: input.workspaceSha256,
        noteCount: input.noteCount,
        folderCount: input.folderCount,
        dataCount: input.dataCount,
      };
      return { backup, prunedCount: 0 };
    },
    download: async () => ({ bytes: new Uint8Array(), sha256: null }),
    remove: async () => {},
    reportFailure: async (input) => {
      failures.push(input);
    },
    ...overrides,
  };
}

describe('runCloudBackup & maybeRunAutoBackup', () => {
  it('flushes writes, acquires lock, uploads zip with both checksums, and reports progress', async () => {
    const repo = new InMemoryCloudRepository();
    const uid = 'u1';
    await repo.writeNote(uid, 'Note.md', '# Hello');
    const flush = vi.fn(async () => {});
    const client = makeFakeApi();
    const phases: string[] = [];

    const res = await runCloudBackup({
      account: { repo, user: { uid, email: null, displayName: null, photoURL: null }, flush },
      client,
      trigger: 'manual',
      makeHolderId: () => 'holder-1',
      onProgress: (p) => phases.push(p.phase),
    });

    expect(flush).toHaveBeenCalledOnce();
    expect(res.status).toBe('created');
    expect(client.uploaded).toHaveLength(1);
    expect(client.uploaded[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(client.uploaded[0].workspaceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(client.uploaded[0].sha256).not.toBe(client.uploaded[0].workspaceSha256);
    expect(phases).toEqual(['locking', 'flushing', 'reading', 'compressing', 'uploading', 'done']);
  });

  it('auto skips silently on lock conflict; manual throws loudly', async () => {
    const repo = new InMemoryCloudRepository();
    const account = { repo, user: { uid: 'u1', email: null, displayName: null, photoURL: null }, flush: async () => {} };
    const client = makeFakeApi({
      acquireLock: async () => {
        throw new BackupError('backup_in_progress', 409);
      },
    });

    const autoRes = await runCloudBackup({ account, client, trigger: 'auto', logError: vi.fn() });
    expect(autoRes).toEqual({ status: 'skipped', reason: 'locked' });

    await expect(runCloudBackup({ account, client, trigger: 'manual', logError: vi.fn() })).rejects.toThrow(
      /already in progress/i,
    );
  });

  it('reports failure, logs, and releases lock when upload throws', async () => {
    const repo = new InMemoryCloudRepository();
    await repo.writeNote('u1', 'Note.md', 'content');
    const account = { repo, user: { uid: 'u1', email: null, displayName: null, photoURL: null }, flush: async () => {} };
    const logError = vi.fn();
    const client = makeFakeApi({
      upload: async () => {
        throw new Error('network boom');
      },
    });

    await expect(
      runCloudBackup({ account, client, trigger: 'manual', makeHolderId: () => 'h-fail', logError }),
    ).rejects.toThrow('network boom');

    expect(logError).toHaveBeenCalledOnce();
    expect(client.failures).toEqual([{ holderId: 'h-fail', trigger: 'manual', error: 'network boom' }]);
    expect(client.released).toContain('h-fail');
  });

  it('skips auto backup when unchanged (matching workspaceSha256)', async () => {
    const repo = new InMemoryCloudRepository();
    await repo.writeNote('u1', 'Note.md', 'same content');
    const account = { repo, user: { uid: 'u1', email: null, displayName: null, photoURL: null }, flush: async () => {} };
    const client = makeFakeApi();

    const first = await runCloudBackup({ account, client, trigger: 'auto' });
    expect(first.status).toBe('created');
    if (first.status !== 'created') return;

    const second = await runCloudBackup({
      account,
      client,
      trigger: 'auto',
      lastWorkspaceSha256: first.workspaceSha256,
    });
    expect(second).toEqual({ status: 'skipped', reason: 'unchanged' });
    expect(client.uploaded).toHaveLength(1);
  });

  it('maybeRunAutoBackup checks metadata without reading Firestore when backed up within 24h', async () => {
    const repo = new InMemoryCloudRepository();
    const exportSpy = vi.spyOn(repo, 'exportWorkspace');
    const account = { repo, user: { uid: 'u1', email: null, displayName: null, photoURL: null }, flush: async () => {} };
    const now = new Date('2026-12-31T12:00:00.000Z');
    const recent = new Date(now.getTime() - AUTO_BACKUP_INTERVAL_MS + 60_000).toISOString();

    const client = makeFakeApi({
      list: async () => ({
        backups: [],
        status: {
          lastAttemptAt: recent,
          lastSuccessAt: recent,
          lastSha256: null,
          lastWorkspaceSha256: null,
          lastStatus: 'ok',
          lastError: null,
        },
        lock: null,
        retentionPolicy: { daily: 7, weekly: 4, monthly: 3 },
      }),
    });

    const res = await maybeRunAutoBackup({ account, client, now: () => now });
    expect(res).toEqual({ status: 'skipped', reason: 'not_due' });
    expect(exportSpy).not.toHaveBeenCalled();
  });

  it('uses v2 CAS incremental upload and reconstructs a verified ZIP on download', async () => {
    const repo = new InMemoryCloudRepository();
    await repo.writeNote('u1', 'Same.md', 'unchanged');
    await repo.writeNote('u1', 'Changed.md', 'v1');
    const account = { repo, user: { uid: 'u1', email: null, displayName: null, photoURL: null }, flush: async () => {} };

    const blobs = new Map<string, { bytes: Uint8Array; encoding: 'gzip' | 'identity' }>();
    const manifests = new Map<string, BackupManifest>();
    const uploadedHashes: string[] = [];

    const client = makeFakeApi({
      findMissingBlobs: async (hashes) => hashes.filter((h) => !blobs.has(h)),
      uploadBlob: async (input) => {
        uploadedHashes.push(input.sha256);
        blobs.set(input.sha256, { bytes: input.bytes, encoding: input.encoding });
        return { deduplicated: false };
      },
      commitCasBackup: async (input) => {
        const id = `bk_cas_${manifests.size + 1}`;
        manifests.set(id, input.manifest);
        return {
          backup: {
            id,
            trigger: input.trigger,
            createdAt: input.manifest.createdAt,
            sizeBytes: 100,
            sha256: 'c'.repeat(64),
            workspaceSha256: input.manifest.workspaceSha256,
            noteCount: input.manifest.counts.notes,
            folderCount: input.manifest.counts.folders,
            dataCount: input.manifest.counts.data,
            format: 'cas',
            logicalBytes: 100,
          },
          prunedCount: 0,
        };
      },
      getCasManifest: async (id) => manifests.get(id)!,
      downloadBlob: async (sha256) => blobs.get(sha256)!,
    });

    const first = await runCloudBackup({ account, client, trigger: 'manual' });
    expect(first.status).toBe('created');
    expect(uploadedHashes).toHaveLength(2);

    // Edit only one note: second snapshot uploads ONLY 1 blob!
    uploadedHashes.length = 0;
    await repo.writeNote('u1', 'Changed.md', 'v2');
    const second = await runCloudBackup({ account, client, trigger: 'manual' });
    expect(second.status).toBe('created');
    expect(uploadedHashes).toHaveLength(1);
    if (second.status !== 'created') return;

    const zipBytes = await downloadBackupArchive(client, second.backup);
    const parsed = await parseBackupZip(zipBytes);
    expect(parsed.workspace.notes).toEqual([
      { path: 'Changed.md', body: 'v2' },
      { path: 'Same.md', body: 'unchanged' },
    ]);
  });
});
