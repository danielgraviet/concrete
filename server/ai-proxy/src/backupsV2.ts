/**
 * Pure helpers & Worker handlers for Vault Backups v2 (content-addressed blobs + manifests).
 *
 * R2 layout (completely isolated from `/v1/files`'s `users/<uid>/...`):
 *   backup-blobs/<uid>/<sha256>         immutable content-addressed file bytes (gzip or raw)
 *   backup-manifests/<uid>/<id>.json    immutable JSON manifest referencing blob sha256s
 *
 * D1 tracks per-user blob inventory (`backup_blobs`) and snapshot metadata (`backups`
 * with `format = 'cas'`). Only blobs unreferenced by EVERY remaining CAS manifest are
 * garbage-collected after GFS pruning or manual deletion.
 */
import type { BackupLock, BackupRecord, BackupStatus, BackupStore, BackupSummary, BackupTrigger } from "./backups";
import { BACKUP_LOCK_TTL_MS, GFS_POLICY, selectBackupsToPrune } from "./backups";
import { json, type Cors } from "./http";

export const MAX_BLOB_BYTES = 2 * 1024 * 1024;
export const MAX_MANIFEST_ENTRIES = 20_000;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type BlobEncoding = "gzip" | "identity";

export interface BackupBlobRecord {
  uid: string;
  sha256: string;
  sizeBytes: number;
  storedBytes: number;
  encoding: BlobEncoding;
  r2Key: string;
  createdAt: string;
}

export interface CasManifestEntry {
  zipPath: string;
  sourcePath: string;
  kind: "note" | "data";
  size: number;
  sha256: string;
}

export interface CasManifest {
  schemaVersion: 2;
  createdAt: string;
  workspaceSha256: string;
  counts: {
    notes: number;
    folders: number;
    data: number;
  };
  folders: string[];
  entries: CasManifestEntry[];
}

export interface BackupDedupStats {
  totalLogicalBytes: number;
  totalStoredBytes: number;
  savedBytes: number;
  blobCount: number;
}

export interface CasBlobStore {
  findMissing(uid: string, sha256s: string[]): Promise<string[]>;
  getBlob(uid: string, sha256: string): Promise<BackupBlobRecord | null>;
  listBlobs(uid: string): Promise<BackupBlobRecord[]>;
  upsertBlob(blob: BackupBlobRecord): Promise<void>;
  deleteBlob(uid: string, sha256: string): Promise<void>;
  getDedupStats(uid: string, backups: BackupRecord[]): Promise<BackupDedupStats>;
}

export class D1CasBlobStore implements CasBlobStore {
  constructor(private readonly db: D1Database) {}

  async findMissing(uid: string, sha256s: string[]): Promise<string[]> {
    const unique = [...new Set(sha256s.map((s) => s.toLowerCase()).filter((s) => SHA256_RE.test(s)))];
    if (unique.length === 0) return [];
    const present = new Set<string>();
    // Stay well below SQLite's bound-parameter limit (999; D1 allows 100 per query).
    const CHUNK = 80;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const placeholders = slice.map((_, idx) => `?${idx + 2}`).join(", ");
      const res = await this.db
        .prepare(`SELECT sha256 FROM backup_blobs WHERE uid = ?1 AND sha256 IN (${placeholders})`)
        .bind(uid, ...slice)
        .all<{ sha256: string }>();
      for (const row of res.results ?? []) present.add(row.sha256);
    }
    return unique.filter((s) => !present.has(s));
  }

  async getBlob(uid: string, sha256: string): Promise<BackupBlobRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT uid, sha256, size_bytes, stored_bytes, encoding, r2_key, created_at
         FROM backup_blobs WHERE uid = ?1 AND sha256 = ?2`,
      )
      .bind(uid, sha256)
      .first<{
        uid: string;
        sha256: string;
        size_bytes: number;
        stored_bytes: number;
        encoding: BlobEncoding;
        r2_key: string;
        created_at: string;
      }>();
    if (!row) return null;
    return {
      uid: row.uid,
      sha256: row.sha256,
      sizeBytes: row.size_bytes,
      storedBytes: row.stored_bytes,
      encoding: row.encoding,
      r2Key: row.r2_key,
      createdAt: row.created_at,
    };
  }

  async listBlobs(uid: string): Promise<BackupBlobRecord[]> {
    const res = await this.db
      .prepare(
        `SELECT uid, sha256, size_bytes, stored_bytes, encoding, r2_key, created_at
         FROM backup_blobs WHERE uid = ?1`,
      )
      .bind(uid)
      .all<{
        uid: string;
        sha256: string;
        size_bytes: number;
        stored_bytes: number;
        encoding: BlobEncoding;
        r2_key: string;
        created_at: string;
      }>();
    return (res.results ?? []).map((row) => ({
      uid: row.uid,
      sha256: row.sha256,
      sizeBytes: row.size_bytes,
      storedBytes: row.stored_bytes,
      encoding: row.encoding,
      r2Key: row.r2_key,
      createdAt: row.created_at,
    }));
  }

  async upsertBlob(blob: BackupBlobRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO backup_blobs (uid, sha256, size_bytes, stored_bytes, encoding, r2_key, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .bind(blob.uid, blob.sha256, blob.sizeBytes, blob.storedBytes, blob.encoding, blob.r2Key, blob.createdAt)
      .run();
  }

  async deleteBlob(uid: string, sha256: string): Promise<void> {
    await this.db.prepare("DELETE FROM backup_blobs WHERE uid = ?1 AND sha256 = ?2").bind(uid, sha256).run();
  }

  async getDedupStats(uid: string, backups: BackupRecord[]): Promise<BackupDedupStats> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(stored_bytes), 0) AS stored
         FROM backup_blobs WHERE uid = ?1`,
      )
      .bind(uid)
      .first<{ cnt: number; stored: number }>();
    const zipStored = backups.filter((b) => b.format !== "cas").reduce((acc, b) => acc + b.sizeBytes, 0);
    const totalLogicalBytes = backups.reduce((acc, b) => acc + (b.logicalBytes || b.sizeBytes), 0);
    const totalStoredBytes = (row?.stored ?? 0) + zipStored;
    return {
      totalLogicalBytes,
      totalStoredBytes,
      savedBytes: Math.max(0, totalLogicalBytes - totalStoredBytes),
      blobCount: row?.cnt ?? 0,
    };
  }
}

export async function sha256HexBuffer(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy.buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy.buffer]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Deletes every blob owned by `uid` that is not referenced by any remaining CAS
 * manifest in R2. Fails closed: if a manifest cannot be read/parsed, GC aborts
 * without deleting anything so live snapshots can never lose a blob.
 */
export async function gcOrphanedBlobs(
  uid: string,
  bucket: R2Bucket,
  store: BackupStore,
  blobStore: CasBlobStore,
  log?: (entry: Record<string, unknown>) => void,
): Promise<number> {
  const allBackups = await store.list(uid);
  const casBackups = allBackups.filter((b) => b.format === "cas" && b.manifestKey);
  const referenced = new Set<string>();

  for (const bk of casBackups) {
    const obj = await bucket.get(bk.manifestKey!);
    if (!obj) {
      log?.({ level: "warn", event: "backup_gc_aborted_missing_manifest", uid, id: bk.id });
      return 0;
    }
    let manifest: CasManifest;
    try {
      manifest = JSON.parse(new TextDecoder().decode(await obj.arrayBuffer())) as CasManifest;
      if (!Array.isArray(manifest.entries)) throw new Error("entries missing");
    } catch (err) {
      log?.({ level: "warn", event: "backup_gc_aborted_bad_manifest", uid, id: bk.id, error: String(err) });
      return 0;
    }
    for (const entry of manifest.entries) referenced.add(entry.sha256);
  }

  const allBlobs = await blobStore.listBlobs(uid);
  let deleted = 0;
  for (const blob of allBlobs) {
    if (referenced.has(blob.sha256)) continue;
    await bucket.delete(blob.r2Key);
    await blobStore.deleteBlob(uid, blob.sha256);
    deleted++;
  }
  return deleted;
}

export function isValidCasManifest(raw: unknown): raw is CasManifest {
  if (!raw || typeof raw !== "object") return false;
  const v = raw as Record<string, unknown>;
  if (v.schemaVersion !== 2) return false;
  if (typeof v.createdAt !== "string" || !v.createdAt) return false;
  if (typeof v.workspaceSha256 !== "string" || !SHA256_RE.test(v.workspaceSha256)) return false;
  if (!Array.isArray(v.folders) || !Array.isArray(v.entries)) return false;
  if (v.entries.length > MAX_MANIFEST_ENTRIES) return false;
  for (const e of v.entries) {
    if (!e || typeof e !== "object") return false;
    const item = e as Record<string, unknown>;
    if (item.kind !== "note" && item.kind !== "data") return false;
    if (typeof item.zipPath !== "string" || typeof item.sourcePath !== "string") return false;
    if (typeof item.size !== "number" || item.size < 0) return false;
    if (typeof item.sha256 !== "string" || !SHA256_RE.test(item.sha256)) return false;
  }
  return true;
}

export function backupsV2RouteMethods(pathname: string): string[] | null {
  if (pathname === "/v1/backups/v2/missing") return ["POST"];
  if (pathname === "/v1/backups/v2/commit") return ["POST"];
  if (pathname.startsWith("/v1/backups/v2/blobs/")) return ["GET", "PUT"];
  if (/^\/v1\/backups\/v2\/[^/]+\/manifest$/.test(pathname)) return ["GET"];
  return null;
}

function makeCasBackupId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = crypto.randomUUID().slice(0, 8);
  return `bk_${stamp}_${rand}`;
}

function toSummary(r: BackupRecord): BackupSummary {
  return {
    id: r.id,
    trigger: r.trigger,
    createdAt: r.createdAt,
    sizeBytes: r.sizeBytes,
    sha256: r.sha256,
    workspaceSha256: r.workspaceSha256,
    noteCount: r.noteCount,
    folderCount: r.folderCount,
    dataCount: r.dataCount,
    format: r.format ?? "zip",
    logicalBytes: r.logicalBytes || r.sizeBytes,
  };
}

export interface BackupV2Ctx {
  uid: string;
  bucket: R2Bucket;
  store: BackupStore;
  blobStore: CasBlobStore;
  cors: Cors;
  now: Date;
  log?: (entry: Record<string, unknown>) => void;
}

export async function handleBackupsV2(req: Request, url: URL, ctx: BackupV2Ctx): Promise<Response> {
  const { uid, bucket, store, blobStore, cors, now, log } = ctx;
  const nowIso = now.toISOString();

  if (url.pathname === "/v1/backups/v2/missing" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as { sha256s?: unknown } | null;
    if (!body || !Array.isArray(body.sha256s)) {
      return json(400, { error: "bad_request", detail: "sha256s array is required" }, cors);
    }
    const sha256s = body.sha256s.filter((s): s is string => typeof s === "string");
    const missing = await blobStore.findMissing(uid, sha256s);
    return json(200, { missing }, cors);
  }

  if (url.pathname.startsWith("/v1/backups/v2/blobs/")) {
    const sha256 = decodeURIComponent(url.pathname.slice("/v1/backups/v2/blobs/".length)).toLowerCase();
    if (!SHA256_RE.test(sha256)) {
      return json(400, { error: "bad_request", detail: "invalid sha256" }, cors);
    }

    if (req.method === "GET") {
      const record = await blobStore.getBlob(uid, sha256);
      if (!record) return json(404, { error: "not_found" }, cors);
      const obj = await bucket.get(record.r2Key);
      if (!obj) return json(404, { error: "not_found" }, cors);
      return new Response(obj.body, {
        status: 200,
        headers: {
          ...cors,
          "content-type": "application/octet-stream",
          "content-length": String(obj.size),
          "x-backup-sha256": record.sha256,
          "x-backup-encoding": record.encoding,
          "cache-control": "private, max-age=31536000, immutable",
        },
      });
    }

    const holderId = (req.headers.get("x-backup-holder") ?? "").trim();
    if (!holderId) return json(400, { error: "bad_request", detail: "x-backup-holder header is required" }, cors);
    const lock = await store.getLock(uid, nowIso);
    if (!lock || lock.holderId !== holderId) {
      return json(409, { error: "lock_lost", lock }, cors);
    }

    const encHeader = (req.headers.get("x-backup-encoding") ?? "identity").trim().toLowerCase();
    const encoding: BlobEncoding = encHeader === "gzip" ? "gzip" : "identity";
    const storedBuf = await req.arrayBuffer();
    if (storedBuf.byteLength > MAX_BLOB_BYTES) {
      return json(413, { error: "too_large", limitBytes: MAX_BLOB_BYTES }, cors);
    }
    const storedBytes = new Uint8Array(storedBuf);
    let rawBytes: Uint8Array;
    try {
      rawBytes = encoding === "gzip" ? await gunzipBytes(storedBytes) : storedBytes;
    } catch {
      return json(400, { error: "bad_request", detail: "invalid gzip payload" }, cors);
    }

    const actualSha = await sha256HexBuffer(rawBytes);
    if (actualSha !== sha256) {
      log?.({ level: "error", event: "backup_blob_checksum_mismatch", uid, expected: sha256, actual: actualSha });
      return json(400, { error: "checksum_mismatch", detail: "Blob SHA-256 does not match URL hash" }, cors);
    }

    const r2Key = `backup-blobs/${uid}/${sha256}`;
    const existing = await blobStore.getBlob(uid, sha256);
    if (!existing) {
      await bucket.put(r2Key, storedBytes, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: { sha256, encoding, sizeBytes: String(rawBytes.byteLength) },
      });
      await blobStore.upsertBlob({
        uid,
        sha256,
        sizeBytes: rawBytes.byteLength,
        storedBytes: storedBytes.byteLength,
        encoding,
        r2Key,
        createdAt: nowIso,
      });
    }
    return json(
      200,
      { sha256, sizeBytes: rawBytes.byteLength, storedBytes: existing?.storedBytes ?? storedBytes.byteLength, deduplicated: Boolean(existing) },
      cors,
    );
  }

  if (url.pathname === "/v1/backups/v2/commit" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as {
      holderId?: unknown;
      trigger?: unknown;
      manifest?: unknown;
    } | null;
    const holderId = typeof body?.holderId === "string" ? body.holderId.trim() : "";
    const trigger: BackupTrigger | null = body?.trigger === "manual" || body?.trigger === "auto" ? body.trigger : null;
    if (!holderId || !trigger || !isValidCasManifest(body?.manifest)) {
      return json(400, { error: "bad_request", detail: "holderId, trigger, and valid v2 manifest are required" }, cors);
    }
    const manifest = body.manifest;
    const lock = await store.getLock(uid, nowIso);
    if (!lock || lock.holderId !== holderId) {
      return json(409, { error: "lock_lost", lock }, cors);
    }

    const requiredHashes = manifest.entries.map((e) => e.sha256);
    const missing = await blobStore.findMissing(uid, requiredHashes);
    if (missing.length > 0) {
      return json(400, { error: "missing_blobs", missing }, cors);
    }

    const uniqueHashes = [...new Set(requiredHashes)];
    const logicalBytes = manifest.entries.reduce((sum, e) => sum + e.size, 0);
    const id = makeCasBackupId(now);
    const manifestJson = JSON.stringify(manifest);
    const manifestBytes = new TextEncoder().encode(manifestJson);
    const manifestSha = await sha256HexBuffer(manifestBytes);
    const manifestKey = `backup-manifests/${uid}/${id}.json`;

    // Measure incremental stored bytes from manifest size (+ new blobs were already tracked in backup_blobs).
    const allBlobs = new Map((await blobStore.listBlobs(uid)).map((b) => [b.sha256, b]));
    const referencedStoredBytes = uniqueHashes.reduce((sum, h) => sum + (allBlobs.get(h)?.storedBytes ?? 0), 0);

    const record: BackupRecord = {
      id,
      uid,
      trigger,
      createdAt: nowIso,
      sizeBytes: referencedStoredBytes + manifestBytes.byteLength,
      sha256: manifestSha,
      workspaceSha256: manifest.workspaceSha256,
      noteCount: manifest.counts.notes,
      folderCount: manifest.counts.folders,
      dataCount: manifest.counts.data,
      r2Key: manifestKey,
      format: "cas",
      logicalBytes,
      manifestKey,
    };

    try {
      await bucket.put(manifestKey, manifestBytes, {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { workspaceSha256: manifest.workspaceSha256, trigger, createdAt: nowIso },
      });
      await store.insert(record);
    } catch (err) {
      await bucket.delete(manifestKey).catch(() => {});
      const msg = err instanceof Error ? err.message : String(err);
      await store.setFailure(uid, nowIso, msg).catch(() => {});
      await store.releaseLock(uid, holderId).catch(() => {});
      log?.({ level: "error", event: "backup_v2_commit_failed", uid, trigger, error: msg });
      throw err;
    }

    await store.setSuccess(uid, nowIso, manifestSha, manifest.workspaceSha256);
    await store.releaseLock(uid, holderId);

    const all = await store.list(uid);
    const toPrune = selectBackupsToPrune(all);
    let prunedCount = 0;
    for (const old of toPrune) {
      try {
        await bucket.delete(old.r2Key);
        await store.delete(uid, old.id);
        prunedCount++;
      } catch (err) {
        log?.({ level: "error", event: "backup_prune_failed", uid, id: old.id, error: String(err) });
      }
    }
    const gcCount = prunedCount > 0 ? await gcOrphanedBlobs(uid, bucket, store, blobStore, log) : 0;

    log?.({
      level: "info",
      event: "backup_v2_created",
      uid,
      id,
      trigger,
      logicalBytes,
      storedBytes: record.sizeBytes,
      uniqueBlobs: uniqueHashes.length,
      prunedCount,
      gcCount,
    });

    return json(201, { backup: toSummary(record), prunedCount, gcCount }, cors);
  }

  const manifestMatch = /^\/v1\/backups\/v2\/([^/]+)\/manifest$/.exec(url.pathname);
  if (manifestMatch && req.method === "GET") {
    const id = decodeURIComponent(manifestMatch[1]);
    const record = await store.get(uid, id);
    if (!record || record.format !== "cas" || !record.manifestKey) {
      return json(404, { error: "not_found" }, cors);
    }
    const obj = await bucket.get(record.manifestKey);
    if (!obj) return json(404, { error: "not_found" }, cors);
    return new Response(obj.body, {
      status: 200,
      headers: {
        ...cors,
        "content-type": "application/json",
        "cache-control": "private, max-age=31536000, immutable",
      },
    });
  }

  return json(404, { error: "not_found" }, cors);
}

export { BACKUP_LOCK_TTL_MS, GFS_POLICY };
export type { BackupLock, BackupStatus };
