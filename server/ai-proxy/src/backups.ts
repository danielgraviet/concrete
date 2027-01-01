/**
 * Cloud backup storage and GFS retention helpers for the proxy Worker.
 * Metadata, lease locks, and per-user status live in D1 (`0004_backups.sql`);
 * immutable ZIP blobs live in R2 under `backups/<uid>/<id>.zip`, completely
 * isolated from `/v1/files` (`users/<uid>/...`).
 */
import type { Config } from "./config";
import type { BackupDedupStats, CasBlobStore } from "./backupsV2";
import { backupsV2RouteMethods, gcOrphanedBlobs, handleBackupsV2 } from "./backupsV2";
import { json, type Cors } from "./http";

export type BackupTrigger = "manual" | "auto";
export type BackupFormat = "zip" | "cas";

export interface BackupRecord {
  id: string;
  uid: string;
  trigger: BackupTrigger;
  createdAt: string;
  sizeBytes: number;
  sha256: string;
  workspaceSha256: string;
  noteCount: number;
  folderCount: number;
  dataCount: number;
  r2Key: string;
  format?: BackupFormat;
  logicalBytes?: number;
  manifestKey?: string | null;
}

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
  format: BackupFormat;
  logicalBytes: number;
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
  lastStatus: "ok" | "failed" | null;
  lastError: string | null;
}

export interface BackupStore {
  list(uid: string): Promise<BackupRecord[]>;
  get(uid: string, id: string): Promise<BackupRecord | null>;
  insert(record: BackupRecord): Promise<void>;
  delete(uid: string, id: string): Promise<BackupRecord | null>;
  getLock(uid: string, nowIso: string): Promise<BackupLock | null>;
  acquireLock(uid: string, lock: BackupLock, nowIso: string): Promise<{ ok: true; lock: BackupLock } | { ok: false; lock: BackupLock }>;
  releaseLock(uid: string, holderId: string): Promise<void>;
  getStatus(uid: string): Promise<BackupStatus>;
  setSuccess(uid: string, at: string, sha256: string, workspaceSha256: string): Promise<void>;
  setFailure(uid: string, at: string, error: string): Promise<void>;
}

export interface BackupDeps {
  bucket: R2Bucket;
  store: BackupStore;
  blobStore?: CasBlobStore;
}

export const BACKUP_LOCK_TTL_MS = 2 * 60 * 1000;
export const DEFAULT_MAX_BACKUP_BYTES = 50 * 1024 * 1024;
export const GFS_POLICY = {
  daily: 7,
  weekly: 4,
  monthly: 3,
} as const;

const SHA256_RE = /^[0-9a-f]{64}$/;
const BACKUP_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;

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

function emptyStatus(): BackupStatus {
  return {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastSha256: null,
    lastWorkspaceSha256: null,
    lastStatus: null,
    lastError: null,
  };
}

/** ISO week key in UTC (e.g. `2026-W53`) for GFS weekly deduplication. */
function utcWeekKey(date: Date): string {
  const tmp = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = tmp.getUTCDay() || 7;
  tmp.setUTCDate(tmp.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((tmp.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${tmp.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcMonthKey(date: Date): string {
  return date.toISOString().slice(0, 7);
}

/**
 * Grandfather-Father-Son retention: keeps the newest snapshot for up to
 * 7 distinct UTC days, 4 distinct UTC ISO weeks, and 3 distinct UTC months.
 * Always retains the newest snapshot overall. Returns records to delete.
 */
export function selectBackupsToPrune(
  records: BackupRecord[],
  policy: { daily: number; weekly: number; monthly: number } = GFS_POLICY,
): BackupRecord[] {
  const sorted = [...records].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (sorted.length <= 1) return [];

  const keepIds = new Set<string>([sorted[0].id]);
  const keptDays = new Set<string>();
  const keptWeeks = new Set<string>();
  const keptMonths = new Set<string>();

  for (const r of sorted) {
    const d = new Date(r.createdAt);
    if (Number.isNaN(d.getTime())) continue;
    const day = utcDayKey(d);
    const week = utcWeekKey(d);
    const month = utcMonthKey(d);

    let keep = false;
    if (!keptDays.has(day) && keptDays.size < policy.daily) {
      keptDays.add(day);
      keep = true;
    }
    if (!keptWeeks.has(week) && keptWeeks.size < policy.weekly) {
      keptWeeks.add(week);
      keep = true;
    }
    if (!keptMonths.has(month) && keptMonths.size < policy.monthly) {
      keptMonths.add(month);
      keep = true;
    }
    if (keep) keepIds.add(r.id);
  }

  return sorted.filter((r) => !keepIds.has(r.id));
}

export class D1BackupStore implements BackupStore {
  constructor(private readonly db: D1Database) {}

  async list(uid: string): Promise<BackupRecord[]> {
    const res = await this.db
      .prepare(
        `SELECT id, uid, trigger, created_at, size_bytes, sha256, workspace_sha256, note_count, folder_count, data_count, r2_key, format, logical_bytes, manifest_key
         FROM backups WHERE uid = ?1 ORDER BY created_at DESC`,
      )
      .bind(uid)
      .all<{
        id: string;
        uid: string;
        trigger: BackupTrigger;
        created_at: string;
        size_bytes: number;
        sha256: string;
        workspace_sha256: string;
        note_count: number;
        folder_count: number;
        data_count: number;
        r2_key: string;
        format: BackupFormat | null;
        logical_bytes: number | null;
        manifest_key: string | null;
      }>();
    return (res.results ?? []).map((row) => ({
      id: row.id,
      uid: row.uid,
      trigger: row.trigger,
      createdAt: row.created_at,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      workspaceSha256: row.workspace_sha256,
      noteCount: row.note_count,
      folderCount: row.folder_count,
      dataCount: row.data_count,
      r2Key: row.r2_key,
      format: row.format ?? "zip",
      logicalBytes: row.logical_bytes ?? row.size_bytes,
      manifestKey: row.manifest_key ?? null,
    }));
  }

  async get(uid: string, id: string): Promise<BackupRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT id, uid, trigger, created_at, size_bytes, sha256, workspace_sha256, note_count, folder_count, data_count, r2_key, format, logical_bytes, manifest_key
         FROM backups WHERE uid = ?1 AND id = ?2`,
      )
      .bind(uid, id)
      .first<{
        id: string;
        uid: string;
        trigger: BackupTrigger;
        created_at: string;
        size_bytes: number;
        sha256: string;
        workspace_sha256: string;
        note_count: number;
        folder_count: number;
        data_count: number;
        r2_key: string;
        format: BackupFormat | null;
        logical_bytes: number | null;
        manifest_key: string | null;
      }>();
    if (!row) return null;
    return {
      id: row.id,
      uid: row.uid,
      trigger: row.trigger,
      createdAt: row.created_at,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      workspaceSha256: row.workspace_sha256,
      noteCount: row.note_count,
      folderCount: row.folder_count,
      dataCount: row.data_count,
      r2Key: row.r2_key,
      format: row.format ?? "zip",
      logicalBytes: row.logical_bytes ?? row.size_bytes,
      manifestKey: row.manifest_key ?? null,
    };
  }

  async insert(record: BackupRecord): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO backups (id, uid, trigger, created_at, size_bytes, sha256, workspace_sha256, note_count, folder_count, data_count, r2_key, format, logical_bytes, manifest_key)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
      )
      .bind(
        record.id,
        record.uid,
        record.trigger,
        record.createdAt,
        record.sizeBytes,
        record.sha256,
        record.workspaceSha256,
        record.noteCount,
        record.folderCount,
        record.dataCount,
        record.r2Key,
        record.format ?? "zip",
        record.logicalBytes ?? record.sizeBytes,
        record.manifestKey ?? null,
      )
      .run();
  }

  async delete(uid: string, id: string): Promise<BackupRecord | null> {
    const existing = await this.get(uid, id);
    if (!existing) return null;
    await this.db.prepare("DELETE FROM backups WHERE uid = ?1 AND id = ?2").bind(uid, id).run();
    return existing;
  }

  async getLock(uid: string, nowIso: string): Promise<BackupLock | null> {
    const row = await this.db
      .prepare("SELECT holder_id, trigger, started_at, expires_at FROM backup_locks WHERE uid = ?1")
      .bind(uid)
      .first<{ holder_id: string; trigger: BackupTrigger; started_at: string; expires_at: string }>();
    if (!row || row.expires_at <= nowIso) return null;
    return {
      holderId: row.holder_id,
      trigger: row.trigger,
      startedAt: row.started_at,
      expiresAt: row.expires_at,
    };
  }

  async acquireLock(
    uid: string,
    lock: BackupLock,
    nowIso: string,
  ): Promise<{ ok: true; lock: BackupLock } | { ok: false; lock: BackupLock }> {
    // Atomic upsert: only replaces an existing lock when expired or already held by the same holder.
    const row = await this.db
      .prepare(
        `INSERT INTO backup_locks (uid, holder_id, trigger, started_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(uid) DO UPDATE SET
           holder_id = excluded.holder_id,
           trigger = excluded.trigger,
           started_at = excluded.started_at,
           expires_at = excluded.expires_at
         WHERE backup_locks.expires_at <= ?6 OR backup_locks.holder_id = excluded.holder_id
         RETURNING holder_id, trigger, started_at, expires_at`,
      )
      .bind(uid, lock.holderId, lock.trigger, lock.startedAt, lock.expiresAt, nowIso)
      .first<{ holder_id: string; trigger: BackupTrigger; started_at: string; expires_at: string }>();
    if (row) {
      return {
        ok: true,
        lock: {
          holderId: row.holder_id,
          trigger: row.trigger,
          startedAt: row.started_at,
          expiresAt: row.expires_at,
        },
      };
    }
    const current = await this.getLock(uid, nowIso);
    return { ok: false, lock: current ?? lock };
  }

  async releaseLock(uid: string, holderId: string): Promise<void> {
    await this.db
      .prepare("DELETE FROM backup_locks WHERE uid = ?1 AND holder_id = ?2")
      .bind(uid, holderId)
      .run();
  }

  async getStatus(uid: string): Promise<BackupStatus> {
    const row = await this.db
      .prepare(
        `SELECT last_attempt_at, last_success_at, last_sha256, last_workspace_sha256, last_status, last_error
         FROM backup_status WHERE uid = ?1`,
      )
      .bind(uid)
      .first<{
        last_attempt_at: string | null;
        last_success_at: string | null;
        last_sha256: string | null;
        last_workspace_sha256: string | null;
        last_status: "ok" | "failed" | null;
        last_error: string | null;
      }>();
    if (!row) return emptyStatus();
    return {
      lastAttemptAt: row.last_attempt_at,
      lastSuccessAt: row.last_success_at,
      lastSha256: row.last_sha256,
      lastWorkspaceSha256: row.last_workspace_sha256,
      lastStatus: row.last_status,
      lastError: row.last_error,
    };
  }

  async setSuccess(uid: string, at: string, sha256: string, workspaceSha256: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO backup_status (uid, last_attempt_at, last_success_at, last_sha256, last_workspace_sha256, last_status, last_error)
         VALUES (?1, ?2, ?2, ?3, ?4, 'ok', NULL)
         ON CONFLICT(uid) DO UPDATE SET
           last_attempt_at = excluded.last_attempt_at,
           last_success_at = excluded.last_success_at,
           last_sha256 = excluded.last_sha256,
           last_workspace_sha256 = excluded.last_workspace_sha256,
           last_status = 'ok',
           last_error = NULL`,
      )
      .bind(uid, at, sha256, workspaceSha256)
      .run();
  }

  async setFailure(uid: string, at: string, error: string): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO backup_status (uid, last_attempt_at, last_status, last_error)
         VALUES (?1, ?2, 'failed', ?3)
         ON CONFLICT(uid) DO UPDATE SET
           last_attempt_at = excluded.last_attempt_at,
           last_status = 'failed',
           last_error = excluded.last_error`,
      )
      .bind(uid, at, error.slice(0, 500))
      .run();
  }
}

export function backupsRouteMethods(pathname: string): string[] | null {
  const v2 = backupsV2RouteMethods(pathname);
  if (v2) return v2;
  if (pathname === "/v1/backups") return ["GET", "POST"];
  if (pathname === "/v1/backups/lock") return ["POST", "DELETE"];
  if (pathname === "/v1/backups/failure") return ["POST"];
  if (pathname.startsWith("/v1/backups/")) return ["GET", "DELETE"];
  return null;
}

interface BackupCtx {
  uid: string;
  config: Config;
  backups: BackupDeps;
  cors: Cors;
  now: Date;
  log?: (entry: Record<string, unknown>) => void;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function parseTrigger(raw: unknown): BackupTrigger | null {
  return raw === "manual" || raw === "auto" ? raw : null;
}

function parseNonNegInt(raw: string | null): number {
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function makeBackupId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = crypto.randomUUID().slice(0, 8);
  return `bk_${stamp}_${rand}`;
}

export async function handleBackups(req: Request, url: URL, ctx: BackupCtx): Promise<Response> {
  const { uid, backups, cors, now, log } = ctx;
  const nowIso = now.toISOString();

  if (backupsV2RouteMethods(url.pathname)) {
    if (!backups.blobStore) return json(503, { error: "backups_v2_unavailable" }, cors);
    return handleBackupsV2(req, url, {
      uid,
      bucket: backups.bucket,
      store: backups.store,
      blobStore: backups.blobStore,
      cors,
      now,
      log,
    });
  }

  if (url.pathname === "/v1/backups" && req.method === "GET") {
    const [records, status, lock] = await Promise.all([
      backups.store.list(uid),
      backups.store.getStatus(uid),
      backups.store.getLock(uid, nowIso),
    ]);
    const stats: BackupDedupStats | undefined = backups.blobStore
      ? await backups.blobStore.getDedupStats(uid, records)
      : undefined;
    return json(
      200,
      { backups: records.map(toSummary), status, lock, retentionPolicy: GFS_POLICY, ...(stats ? { stats } : {}) },
      { ...cors, "cache-control": "private, no-store" },
    );
  }

  if (url.pathname === "/v1/backups/lock") {
    if (req.method === "POST") {
      const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
      const holderId = typeof body?.holderId === "string" ? body.holderId.trim() : "";
      const trigger = parseTrigger(body?.trigger);
      if (!holderId || holderId.length > 128 || !trigger) {
        return json(400, { error: "bad_request", detail: "holderId and trigger ('manual' | 'auto') are required" }, cors);
      }
      const expiresAt = new Date(now.getTime() + BACKUP_LOCK_TTL_MS).toISOString();
      const result = await backups.store.acquireLock(
        uid,
        { holderId, trigger, startedAt: nowIso, expiresAt },
        nowIso,
      );
      if (!result.ok) {
        log?.({ level: "info", event: "backup_lock_conflict", uid, trigger, holderId: result.lock.holderId });
        return json(409, { error: "backup_in_progress", lock: result.lock }, cors);
      }
      return json(200, { lock: result.lock }, cors);
    }
    const holderId = (url.searchParams.get("holderId") ?? "").trim();
    if (!holderId) return json(400, { error: "bad_request", detail: "holderId query param is required" }, cors);
    await backups.store.releaseLock(uid, holderId);
    return json(200, { ok: true }, cors);
  }

  if (url.pathname === "/v1/backups/failure" && req.method === "POST") {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const trigger = parseTrigger(body?.trigger) ?? "manual";
    const holderId = typeof body?.holderId === "string" ? body.holderId.trim() : "";
    const errorMsg = typeof body?.error === "string" && body.error.trim() ? body.error.trim() : "Backup failed";
    await backups.store.setFailure(uid, nowIso, errorMsg);
    if (holderId) await backups.store.releaseLock(uid, holderId);
    log?.({ level: "error", event: "backup_failed", uid, trigger, error: errorMsg.slice(0, 500) });
    return json(200, { ok: true }, cors);
  }

  if (url.pathname === "/v1/backups" && req.method === "POST") {
    const declaredType = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (declaredType !== "application/zip") {
      return json(415, { error: "unsupported_type", detail: "expected application/zip" }, cors);
    }
    const holderId = (req.headers.get("x-backup-holder") ?? "").trim();
    const trigger = parseTrigger(req.headers.get("x-backup-trigger"));
    const claimedSha = (req.headers.get("x-backup-sha256") ?? "").trim().toLowerCase();
    const rawWorkspaceSha = (req.headers.get("x-backup-workspace-sha256") ?? "").trim().toLowerCase();
    const workspaceSha256 = SHA256_RE.test(rawWorkspaceSha) ? rawWorkspaceSha : claimedSha;
    if (!holderId || !trigger || !SHA256_RE.test(claimedSha)) {
      return json(
        400,
        { error: "bad_request", detail: "x-backup-holder, x-backup-trigger, and hex x-backup-sha256 headers are required" },
        cors,
      );
    }

    const activeLock = await backups.store.getLock(uid, nowIso);
    if (!activeLock || activeLock.holderId !== holderId) {
      return json(409, { error: "lock_lost", lock: activeLock }, cors);
    }

    const limitBytes = DEFAULT_MAX_BACKUP_BYTES;
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > limitBytes) {
      await backups.store.releaseLock(uid, holderId);
      return json(413, { error: "too_large", limitBytes }, cors);
    }
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength === 0) {
      return json(400, { error: "bad_request", detail: "empty backup body" }, cors);
    }
    if (bytes.byteLength > limitBytes) {
      await backups.store.releaseLock(uid, holderId);
      return json(413, { error: "too_large", limitBytes }, cors);
    }

    const actualSha = await sha256Hex(bytes);
    if (actualSha !== claimedSha) {
      const msg = "Backup checksum mismatch during upload";
      await backups.store.setFailure(uid, nowIso, msg);
      await backups.store.releaseLock(uid, holderId);
      log?.({ level: "error", event: "backup_checksum_mismatch", uid, trigger, claimedSha, actualSha });
      return json(400, { error: "checksum_mismatch", detail: msg }, cors);
    }

    const id = makeBackupId(now);
    const r2Key = `backups/${uid}/${id}.zip`;
    const record: BackupRecord = {
      id,
      uid,
      trigger,
      createdAt: nowIso,
      sizeBytes: bytes.byteLength,
      sha256: actualSha,
      workspaceSha256,
      noteCount: parseNonNegInt(req.headers.get("x-backup-notes")),
      folderCount: parseNonNegInt(req.headers.get("x-backup-folders")),
      dataCount: parseNonNegInt(req.headers.get("x-backup-data")),
      r2Key,
    };

    try {
      await backups.bucket.put(r2Key, bytes, {
        httpMetadata: { contentType: "application/zip" },
        customMetadata: { sha256: actualSha, trigger, createdAt: nowIso },
      });
      await backups.store.insert(record);
    } catch (err) {
      await backups.bucket.delete(r2Key).catch(() => {});
      const msg = err instanceof Error ? err.message : String(err);
      await backups.store.setFailure(uid, nowIso, msg).catch(() => {});
      await backups.store.releaseLock(uid, holderId).catch(() => {});
      log?.({ level: "error", event: "backup_store_failed", uid, trigger, error: msg });
      throw err;
    }

    await backups.store.setSuccess(uid, nowIso, actualSha, workspaceSha256);
    await backups.store.releaseLock(uid, holderId);

    // GFS retention pruning is best-effort after the new snapshot is safely stored.
    const all = await backups.store.list(uid);
    const toPrune = selectBackupsToPrune(all);
    let prunedCount = 0;
    for (const old of toPrune) {
      try {
        await backups.bucket.delete(old.r2Key);
        await backups.store.delete(uid, old.id);
        prunedCount++;
      } catch (err) {
        log?.({ level: "error", event: "backup_prune_failed", uid, id: old.id, error: String(err) });
      }
    }

    log?.({
      level: "info",
      event: "backup_created",
      uid,
      id,
      trigger,
      sizeBytes: record.sizeBytes,
      noteCount: record.noteCount,
      prunedCount,
    });

    return json(201, { backup: toSummary(record), prunedCount }, cors);
  }

  const id = decodeURIComponent(url.pathname.slice("/v1/backups/".length));
  if (!BACKUP_ID_RE.test(id)) {
    return json(400, { error: "bad_request", detail: "invalid backup id" }, cors);
  }

  if (req.method === "GET") {
    const record = await backups.store.get(uid, id);
    if (!record) return json(404, { error: "not_found" }, cors);
    if (record.format === "cas") {
      return json(409, { error: "use_v2_download", detail: "This snapshot uses content-addressed v2 storage." }, cors);
    }
    const obj = await backups.bucket.get(record.r2Key);
    if (!obj) return json(404, { error: "not_found" }, cors);
    const day = record.createdAt.slice(0, 10);
    return new Response(obj.body, {
      status: 200,
      headers: {
        ...cors,
        "content-type": "application/zip",
        "content-length": String(obj.size),
        "content-disposition": `attachment; filename="concrete-backup-${day}.zip"`,
        "x-backup-sha256": record.sha256,
        "cache-control": "private, no-store",
      },
    });
  }

  const deleted = await backups.store.delete(uid, id);
  if (!deleted) return json(404, { error: "not_found" }, cors);
  await backups.bucket.delete(deleted.r2Key);
  const gcCount =
    deleted.format === "cas" && backups.blobStore
      ? await gcOrphanedBlobs(uid, backups.bucket, backups.store, backups.blobStore, log)
      : 0;
  log?.({ level: "info", event: "backup_deleted", uid, id, gcCount });
  return json(200, { ok: true, id, gcCount }, cors);
}
