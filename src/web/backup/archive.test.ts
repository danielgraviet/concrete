import { describe, expect, it } from 'vitest';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { InMemoryCloudRepository } from '../../backend/cloud/memory/InMemoryCloudRepository';
import {
  BACKUP_MANIFEST_PATH,
  BackupArchiveError,
  buildBackupZip,
  formatBackupFilename,
  parseBackupZip,
  restoreBackupToRepository,
} from './archive';

describe('backup archive', () => {
  it('round-trips notes, empty folders, and sharded .vault flashcard data losslessly', async () => {
    const src = new InMemoryCloudRepository();
    const ws = 'user-1';
    await src.mkdir(ws, 'Archive/Empty');
    await src.writeNote(ws, 'Stats/Bayes.md', '# Bayes\n\nP(A|B) = P(B|A)P(A)/P(B)\n');
    await src.writeNote(ws, 'Index.md', '# Home\n');
    await src.writeData(ws, '.vault/srs-v2-manifest.json', JSON.stringify({ version: 2, shards: 64 }));
    await src.writeData(ws, '.vault/srs-v2-shard-00.json', JSON.stringify({ card1: { due: '2026-12-31' } }));
    await src.writeData(ws, '.vault/cards-v2-shard-0a.json', JSON.stringify({ c1: { front: 'Q', back: 'A' } }));
    await src.appendData(ws, '.vault/srs-log.jsonl', '{"card":"card1","rating":3}\n');
    await src.appendData(ws, '.vault/srs-log.jsonl', '{"card":"card1","rating":4}\n');

    const exported = await src.exportWorkspace(ws);
    const built = await buildBackupZip(exported, { createdAt: '2026-12-31T12:00:00.000Z' });

    // Confirm raw ZIP contains the expected directory structure & verbatim .vault files.
    const rawZip = unzipSync(built.bytes);
    expect(Object.keys(rawZip)).toContain('Archive/Empty/');
    expect(Object.keys(rawZip)).toContain('Stats/Bayes.md');
    expect(Object.keys(rawZip)).toContain('.vault/srs-v2-manifest.json');
    expect(Object.keys(rawZip)).toContain('.vault/srs-v2-shard-00.json');
    expect(Object.keys(rawZip)).toContain('.vault/srs-log.jsonl');
    expect(Object.keys(rawZip)).toContain(BACKUP_MANIFEST_PATH);

    const parsed = await parseBackupZip(built.bytes);
    expect(parsed.manifest.counts).toEqual({ notes: 2, folders: 3, data: 4 });
    expect(parsed.workspace).toEqual(exported);

    // Restore into a dirty destination repository with replace: true.
    const dest = new InMemoryCloudRepository();
    await dest.writeNote(ws, 'Stale.md', 'should be removed');
    await dest.mkdir(ws, 'OldFolder');
    await dest.writeData(ws, '.vault/stale.json', '{}');

    await restoreBackupToRepository(dest, ws, parsed.workspace, { replace: true });
    expect(await dest.exportWorkspace(ws)).toEqual(exported);
  });

  it('produces the same workspaceSha256 regardless of createdAt timestamp', async () => {
    const exported = {
      notes: [{ path: 'A.md', body: 'hello' }],
      folders: ['Sub'],
      data: [{ key: '.vault/cards.json', text: '[]' }],
    };
    const first = await buildBackupZip(exported, { createdAt: '2026-12-01T00:00:00.000Z' });
    const second = await buildBackupZip(exported, { createdAt: '2026-12-31T00:00:00.000Z' });
    expect(first.manifest.workspaceSha256).toBe(second.manifest.workspaceSha256);
  });

  it('rejects a tampered archive entry checksum', async () => {
    const built = await buildBackupZip({
      notes: [{ path: 'A.md', body: 'original' }],
      folders: [],
      data: [],
    });
    const raw = unzipSync(built.bytes);
    raw['A.md'] = strToU8('tampered');
    const tampered = zipSync(raw);
    await expect(parseBackupZip(tampered)).rejects.toThrow(BackupArchiveError);
    await expect(parseBackupZip(tampered)).rejects.toThrow(/Checksum mismatch/i);
  });

  it('rejects archives missing the manifest', async () => {
    const zip = zipSync({ 'A.md': strToU8('hello') });
    await expect(parseBackupZip(zip)).rejects.toThrow(/missing backup-manifest\.json/i);
  });

  it('rejects path traversal entries in the archive', async () => {
    const built = await buildBackupZip({
      notes: [{ path: 'A.md', body: 'ok' }],
      folders: [],
      data: [],
    });
    const raw = unzipSync(built.bytes);
    raw['../evil.md'] = strToU8('nope');
    await expect(parseBackupZip(zipSync(raw))).rejects.toThrow(/Unsafe/i);
  });

  it('formats backup filenames from ISO dates', () => {
    expect(formatBackupFilename('2026-12-31T18:00:00.000Z')).toBe('concrete-backup-2026-12-31.zip');
  });
});
