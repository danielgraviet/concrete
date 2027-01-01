/**
 * Vendor-free ZIP backup archive builder, verifier, and restore helper.
 *
 * Uses `WorkspaceExport` directly so notes, empty folders, and `.vault/` data
 * (sharded flashcards/SRS state, review logs, etc.) round-trip verbatim.
 *
 * ZIP layout:
 *   backup-manifest.json      schemaVersion, createdAt, workspaceSha256, counts, per-entry sha256
 *   <folder>/                 empty Uint8Array(0) directory entries (preserves empty folders)
 *   <note path>               UTF-8 markdown body (exact folder structure)
 *   .vault/<key>              UTF-8 app data verbatim (if key doesn't already start with `.vault/`)
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import type { CloudRepository, WorkspaceExport, WorkspaceId } from '../../backend/cloud/CloudRepository';

export const BACKUP_SCHEMA_VERSION = 1;
export const BACKUP_MANIFEST_PATH = 'backup-manifest.json';

export type BackupEntryKind = 'note' | 'data';

export interface BackupManifestEntry {
  /** Path inside the ZIP archive. */
  zipPath: string;
  /** Original key/path in `WorkspaceExport`. */
  sourcePath: string;
  kind: BackupEntryKind;
  size: number;
  sha256: string;
}

export interface BackupManifest {
  schemaVersion: number;
  createdAt: string;
  workspaceSha256: string;
  counts: {
    notes: number;
    folders: number;
    data: number;
  };
  folders: string[];
  entries: BackupManifestEntry[];
}

export interface BuiltBackupZip {
  bytes: Uint8Array;
  zipSha256: string;
  manifest: BackupManifest;
}

export interface ParsedBackupZip {
  manifest: BackupManifest;
  workspace: WorkspaceExport;
}

export class BackupArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupArchiveError';
  }
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function validateRelativePath(path: string, label: string): string {
  if (!path || path.startsWith('/') || path.includes('\\')) {
    throw new BackupArchiveError(`Invalid ${label} path: "${path}"`);
  }
  const parts = path.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw new BackupArchiveError(`Unsafe ${label} path: "${path}"`);
    }
  }
  return path;
}

function dataZipPath(key: string): string {
  const clean = validateRelativePath(key, 'data');
  return clean.startsWith('.vault/') ? clean : `.vault/${clean}`;
}

function folderZipPath(folder: string): string {
  return `${validateRelativePath(folder.replace(/\/+$/, ''), 'folder')}/`;
}

/** Deterministic SHA-256 over the full logical workspace (notes, folders, data). */
export async function computeWorkspaceSha256(
  folders: string[],
  entries: Array<{ kind: BackupEntryKind; sourcePath: string; sha256: string }>,
): Promise<string> {
  const canonical = JSON.stringify({
    folders: [...folders].sort(),
    entries: [...entries]
      .sort((a, b) => (a.kind === b.kind ? a.sourcePath.localeCompare(b.sourcePath) : a.kind.localeCompare(b.kind)))
      .map((e) => [e.kind, e.sourcePath, e.sha256]),
  });
  return sha256HexBytes(strToU8(canonical));
}

export interface ExtractedBackup {
  manifest: BackupManifest;
  rawByHash: Map<string, Uint8Array>;
}

/**
 * Extracts normalized folders, per-file SHA-256 entries, unique raw byte blobs,
 * and a deterministic workspace hash. Shared by v1 ZIP export and v2 CAS upload.
 */
export async function extractBackupEntries(
  exported: WorkspaceExport,
  options: { createdAt?: string; schemaVersion?: number } = {},
): Promise<ExtractedBackup> {
  const createdAt = options.createdAt ?? new Date().toISOString();
  const entries: BackupManifestEntry[] = [];
  const rawByHash = new Map<string, Uint8Array>();

  const folders = [...new Set(exported.folders.map((f) => validateRelativePath(f.replace(/\/+$/, ''), 'folder')))].sort();

  const notes = [...exported.notes].sort((a, b) => a.path.localeCompare(b.path));
  for (const note of notes) {
    const zipPath = validateRelativePath(note.path, 'note');
    const raw = strToU8(note.body);
    const sha256 = await sha256HexBytes(raw);
    if (!rawByHash.has(sha256)) rawByHash.set(sha256, raw);
    entries.push({ zipPath, sourcePath: note.path, kind: 'note', size: raw.byteLength, sha256 });
  }

  const dataItems = [...exported.data].sort((a, b) => a.key.localeCompare(b.key));
  for (const item of dataItems) {
    const zipPath = dataZipPath(item.key);
    const raw = strToU8(item.text);
    const sha256 = await sha256HexBytes(raw);
    if (!rawByHash.has(sha256)) rawByHash.set(sha256, raw);
    entries.push({ zipPath, sourcePath: item.key, kind: 'data', size: raw.byteLength, sha256 });
  }

  const workspaceSha256 = await computeWorkspaceSha256(folders, entries);
  const manifest: BackupManifest = {
    schemaVersion: options.schemaVersion ?? BACKUP_SCHEMA_VERSION,
    createdAt,
    workspaceSha256,
    counts: {
      notes: notes.length,
      folders: folders.length,
      data: dataItems.length,
    },
    folders,
    entries,
  };
  return { manifest, rawByHash };
}

export async function gzipBytesWeb(bytes: Uint8Array): Promise<{ bytes: Uint8Array; encoding: 'gzip' | 'identity' }> {
  if (typeof globalThis.CompressionStream === 'undefined') {
    return { bytes, encoding: 'identity' };
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy.buffer]).stream().pipeThrough(new CompressionStream('gzip'));
  const gz = new Uint8Array(await new Response(stream).arrayBuffer());
  return gz.byteLength < bytes.byteLength ? { bytes: gz, encoding: 'gzip' } : { bytes, encoding: 'identity' };
}

export async function gunzipBytesWeb(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function buildBackupZip(
  exported: WorkspaceExport,
  options: { createdAt?: string; compressionLevel?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 } = {},
): Promise<BuiltBackupZip> {
  const level = options.compressionLevel ?? 6;
  const { manifest, rawByHash } = await extractBackupEntries(exported, { createdAt: options.createdAt });
  const files: Zippable = {};

  for (const folder of manifest.folders) {
    files[folderZipPath(folder)] = [new Uint8Array(0), { level: 0 }];
  }
  for (const entry of manifest.entries) {
    const raw = rawByHash.get(entry.sha256)!;
    files[entry.zipPath] = [raw, { level }];
  }
  files[BACKUP_MANIFEST_PATH] = [strToU8(JSON.stringify(manifest, null, 2)), { level }];

  const bytes = zipSync(files, { level });
  const zipSha256 = await sha256HexBytes(bytes);
  return { bytes, zipSha256, manifest };
}

function isManifest(value: unknown): value is BackupManifest {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.schemaVersion === BACKUP_SCHEMA_VERSION &&
    typeof v.createdAt === 'string' &&
    typeof v.workspaceSha256 === 'string' &&
    Array.isArray(v.folders) &&
    Array.isArray(v.entries)
  );
}

/**
 * Unzips and strictly verifies a backup archive: validates schema version,
 * rejects path traversal, and checks every entry's SHA-256 and the overall
 * workspace hash before returning a `WorkspaceExport`.
 */
export async function parseBackupZip(bytes: Uint8Array): Promise<ParsedBackupZip> {
  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(bytes);
  } catch (err) {
    throw new BackupArchiveError(`Backup archive is corrupted or not a valid ZIP: ${err instanceof Error ? err.message : String(err)}`);
  }

  const manifestRaw = unzipped[BACKUP_MANIFEST_PATH];
  if (!manifestRaw) {
    throw new BackupArchiveError(`Backup archive is missing ${BACKUP_MANIFEST_PATH}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(strFromU8(manifestRaw));
  } catch {
    throw new BackupArchiveError('Backup manifest is not valid JSON');
  }
  if (!isManifest(parsed)) {
    throw new BackupArchiveError('Unsupported or invalid backup manifest');
  }

  for (const zipPath of Object.keys(unzipped)) {
    if (zipPath.endsWith('/')) {
      validateRelativePath(zipPath.replace(/\/+$/, ''), 'folder');
    } else {
      validateRelativePath(zipPath, 'archive entry');
    }
  }

  const notes: WorkspaceExport['notes'] = [];
  const data: WorkspaceExport['data'] = [];
  const folders = [...new Set(parsed.folders.map((f) => validateRelativePath(f.replace(/\/+$/, ''), 'folder')))].sort();

  for (const entry of parsed.entries) {
    const zipPath = validateRelativePath(entry.zipPath, 'manifest entry');
    const raw = unzipped[zipPath];
    if (!raw) {
      throw new BackupArchiveError(`Backup archive is missing entry "${zipPath}"`);
    }
    const actualSha = await sha256HexBytes(raw);
    if (actualSha !== entry.sha256) {
      throw new BackupArchiveError(`Checksum mismatch for "${zipPath}"`);
    }
    const text = strFromU8(raw);
    if (entry.kind === 'note') {
      notes.push({ path: validateRelativePath(entry.sourcePath, 'note'), body: text });
    } else if (entry.kind === 'data') {
      data.push({ key: validateRelativePath(entry.sourcePath, 'data'), text });
    } else {
      throw new BackupArchiveError(`Unknown backup entry kind: "${String(entry.kind)}"`);
    }
  }

  const workspaceSha256 = await computeWorkspaceSha256(folders, parsed.entries);
  if (workspaceSha256 !== parsed.workspaceSha256) {
    throw new BackupArchiveError('Backup workspace checksum mismatch');
  }

  notes.sort((a, b) => a.path.localeCompare(b.path));
  data.sort((a, b) => a.key.localeCompare(b.key));
  return { manifest: parsed, workspace: { notes, folders, data } };
}

/**
 * Writes a verified `WorkspaceExport` into `repo`.
 * When `replace` is true, notes/folders/data absent from the snapshot are
 * removed so the workspace matches the snapshot exactly.
 */
export async function restoreBackupToRepository(
  repo: CloudRepository,
  ws: WorkspaceId,
  workspace: WorkspaceExport,
  options: { replace?: boolean } = {},
): Promise<void> {
  if (options.replace) {
    const current = await repo.exportWorkspace(ws);
    const keepNotes = new Set(workspace.notes.map((n) => n.path));
    const keepFolders = new Set(workspace.folders);
    const keepData = new Set(workspace.data.map((d) => d.key));

    for (const n of current.notes) {
      if (!keepNotes.has(n.path)) await repo.remove(ws, n.path);
    }
    // Remove deepest folders first so children go before parents.
    const staleFolders = current.folders
      .filter((f) => !keepFolders.has(f))
      .sort((a, b) => b.length - a.length);
    for (const f of staleFolders) {
      await repo.remove(ws, f).catch(() => {});
    }
    for (const d of current.data) {
      if (!keepData.has(d.key)) await repo.deleteData(ws, d.key);
    }
  }

  for (const folder of workspace.folders) {
    await repo.mkdir(ws, folder);
  }
  for (const note of workspace.notes) {
    await repo.writeNote(ws, note.path, note.body);
  }
  for (const item of workspace.data) {
    await repo.writeData(ws, item.key, item.text);
  }
}

export function formatBackupFilename(iso: string): string {
  const day = iso.slice(0, 10) || 'snapshot';
  return `concrete-backup-${day}.zip`;
}
