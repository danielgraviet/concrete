/**
 * Scheduled Cloudflare Worker cron backup runner (v2 CAS snapshots).
 *
 * Uses a Firebase service account (`BACKUP_SERVICE_ACCOUNT`, optional) to read
 * each due user's workspace over the Firestore REST API, skips unchanged
 * workspaces via `workspaceSha256`, uploads ONLY missing content-addressed
 * gzip blobs to R2, commits an immutable v2 manifest, prunes via GFS, and
 * garbage-collects orphaned blobs.
 *
 * If `BACKUP_SERVICE_ACCOUNT` is not configured, the cron tick logs and exits
 * cleanly without touching D1 or R2.
 */
import { importPKCS8, SignJWT } from "jose";
import {
  BACKUP_LOCK_TTL_MS,
  selectBackupsToPrune,
  type BackupRecord,
  type BackupStore,
} from "./backups";
import {
  gcOrphanedBlobs,
  gzipBytes,
  sha256HexBuffer,
  type CasBlobStore,
  type CasManifest,
  type CasManifestEntry,
} from "./backupsV2";

export const MAX_CRON_USERS_PER_RUN = 25;
export const CRON_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface FirestoreDoc {
  name?: string;
  fields?: Record<string, { stringValue?: string; integerValue?: string; doubleValue?: number; booleanValue?: boolean }>;
}

interface FirestoreListResponse {
  documents?: FirestoreDoc[];
  nextPageToken?: string;
}

export interface ExportedWorkspace {
  notes: Array<{ path: string; body: string }>;
  folders: string[];
  data: Array<{ key: string; text: string }>;
}

function stringField(doc: FirestoreDoc, field: string): string | undefined {
  const val = doc.fields?.[field]?.stringValue;
  return typeof val === "string" ? val : undefined;
}

function intField(doc: FirestoreDoc, field: string): number | undefined {
  const raw = doc.fields?.[field]?.integerValue;
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

async function serviceAccountAccessToken(serviceAccountJson: string, fetchImpl: typeof fetch): Promise<string> {
  const { client_email, private_key } = JSON.parse(serviceAccountJson) as {
    client_email: string;
    private_key: string;
  };
  const endpoint = "https://oauth2.googleapis.com/token";
  const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/datastore" })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(client_email)
    .setAudience(endpoint)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(await importPKCS8(private_key, "RS256"));
  const res = await fetchImpl(endpoint, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!res.ok) throw new Error(`Service account auth failed (${res.status})`);
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

async function listCollection(
  projectId: string,
  accessToken: string,
  uid: string,
  subcollection: "notes" | "folders" | "data",
  fetchImpl: typeof fetch,
  apiBase = "https://firestore.googleapis.com",
): Promise<FirestoreDoc[]> {
  const docs: FirestoreDoc[] = [];
  let pageToken: string | undefined;
  for (;;) {
    const url = new URL(`${apiBase}/v1/projects/${projectId}/databases/(default)/documents/users/${uid}/${subcollection}`);
    url.searchParams.set("pageSize", "300");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetchImpl(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) throw new Error(`Firestore list ${subcollection} failed (${res.status})`);
    const page = (await res.json()) as FirestoreListResponse;
    if (page.documents) docs.push(...page.documents);
    if (!page.nextPageToken) return docs;
    pageToken = page.nextPageToken;
  }
}

export async function exportWorkspaceFromFirestore(options: {
  projectId: string;
  accessToken: string;
  uid: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
}): Promise<ExportedWorkspace> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const [noteDocs, folderDocs, dataDocs] = await Promise.all([
    listCollection(options.projectId, options.accessToken, options.uid, "notes", fetchImpl, options.apiBase),
    listCollection(options.projectId, options.accessToken, options.uid, "folders", fetchImpl, options.apiBase),
    listCollection(options.projectId, options.accessToken, options.uid, "data", fetchImpl, options.apiBase),
  ]);

  const notes = noteDocs
    .map((d) => ({ path: stringField(d, "path") ?? "", body: stringField(d, "body") ?? "" }))
    .filter((n) => n.path.length > 0)
    .sort((a, b) => a.path.localeCompare(b.path));

  const folders = folderDocs
    .map((d) => stringField(d, "path") ?? "")
    .filter((f) => f.length > 0)
    .sort();

  const byKey = new Map<string, { head?: string; parts: Array<{ i: number; text: string }> }>();
  for (const d of dataDocs) {
    const key = stringField(d, "key");
    const text = stringField(d, "text") ?? "";
    if (!key) continue;
    const entry = byKey.get(key) ?? { parts: [] };
    const part = intField(d, "part");
    if (part !== undefined) entry.parts.push({ i: part, text });
    else entry.head = text;
    byKey.set(key, entry);
  }

  const data = [...byKey.entries()]
    .filter(([, e]) => e.head !== undefined)
    .map(([key, e]) => ({
      key,
      text: e.parts.sort((a, b) => a.i - b.i).map((p) => p.text).join("") + e.head!,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));

  return { notes, folders, data };
}

export async function computeWorkspaceSha256(
  folders: string[],
  entries: Array<{ kind: "note" | "data"; sourcePath: string; sha256: string }>,
): Promise<string> {
  const canonical = JSON.stringify({
    folders: [...folders].sort(),
    entries: [...entries]
      .sort((a, b) => (a.kind === b.kind ? a.sourcePath.localeCompare(b.sourcePath) : a.kind.localeCompare(b.kind)))
      .map((e) => [e.kind, e.sourcePath, e.sha256]),
  });
  return sha256HexBuffer(new TextEncoder().encode(canonical));
}

export async function listDueBackupUsers(db: D1Database, cutoffIso: string, limit = MAX_CRON_USERS_PER_RUN): Promise<string[]> {
  const res = await db
    .prepare(
      `WITH known AS (
         SELECT uid FROM backup_status
         UNION SELECT uid FROM backups
         UNION SELECT uid FROM usage
       )
       SELECT k.uid
       FROM known k
       LEFT JOIN backup_status s ON s.uid = k.uid
       WHERE s.last_success_at IS NULL OR s.last_success_at <= ?1
       ORDER BY COALESCE(s.last_success_at, '') ASC
       LIMIT ?2`,
    )
    .bind(cutoffIso, limit)
    .all<{ uid: string }>();
  return (res.results ?? []).map((r) => r.uid);
}

export interface CronBackupDeps {
  db: D1Database;
  bucket: R2Bucket;
  store: BackupStore;
  blobStore: CasBlobStore;
  projectId: string;
  serviceAccountJson?: string;
  exportUser?: (uid: string) => Promise<ExportedWorkspace>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  log?: (entry: Record<string, unknown>) => void;
}

export interface CronBackupSummary {
  skipped: boolean;
  checked: number;
  created: number;
  unchanged: number;
  locked: number;
  failed: number;
}

function makeCronBackupId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = crypto.randomUUID().slice(0, 8);
  return `bk_${stamp}_${rand}`;
}

export async function runScheduledBackups(deps: CronBackupDeps): Promise<CronBackupSummary> {
  const { db, bucket, store, blobStore, projectId, log } = deps;
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();

  if (!deps.exportUser && !deps.serviceAccountJson) {
    log?.({ level: "info", event: "backup_cron_skipped_no_credentials" });
    return { skipped: true, checked: 0, created: 0, unchanged: 0, locked: 0, failed: 0 };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const accessToken = deps.exportUser ? "" : await serviceAccountAccessToken(deps.serviceAccountJson!, fetchImpl);
  const cutoffIso = new Date(now.getTime() - CRON_BACKUP_INTERVAL_MS).toISOString();
  const users = await listDueBackupUsers(db, cutoffIso);

  const summary: CronBackupSummary = { skipped: false, checked: users.length, created: 0, unchanged: 0, locked: 0, failed: 0 };
  const encoder = new TextEncoder();

  for (const uid of users) {
    const holderId = `cron-${crypto.randomUUID()}`;
    const expiresAt = new Date(now.getTime() + BACKUP_LOCK_TTL_MS).toISOString();
    const lockRes = await store.acquireLock(uid, { holderId, trigger: "auto", startedAt: nowIso, expiresAt }, nowIso);
    if (!lockRes.ok) {
      summary.locked++;
      continue;
    }

    try {
      const exported = deps.exportUser
        ? await deps.exportUser(uid)
        : await exportWorkspaceFromFirestore({ projectId, accessToken, uid, fetchImpl });

      const folders = [...new Set(exported.folders.map((f) => f.replace(/\/+$/, "")).filter(Boolean))].sort();
      const rawByHash = new Map<string, Uint8Array>();
      const entries: CasManifestEntry[] = [];

      for (const note of [...exported.notes].sort((a, b) => a.path.localeCompare(b.path))) {
        const raw = encoder.encode(note.body);
        const sha256 = await sha256HexBuffer(raw);
        rawByHash.set(sha256, raw);
        entries.push({ zipPath: note.path, sourcePath: note.path, kind: "note", size: raw.byteLength, sha256 });
      }
      for (const item of [...exported.data].sort((a, b) => a.key.localeCompare(b.key))) {
        const raw = encoder.encode(item.text);
        const sha256 = await sha256HexBuffer(raw);
        const zipPath = item.key.startsWith(".vault/") ? item.key : `.vault/${item.key}`;
        rawByHash.set(sha256, raw);
        entries.push({ zipPath, sourcePath: item.key, kind: "data", size: raw.byteLength, sha256 });
      }

      const workspaceSha256 = await computeWorkspaceSha256(folders, entries);
      const status = await store.getStatus(uid);
      if (status.lastWorkspaceSha256 && status.lastWorkspaceSha256 === workspaceSha256) {
        summary.unchanged++;
        await store.releaseLock(uid, holderId);
        continue;
      }

      const missing = await blobStore.findMissing(uid, [...rawByHash.keys()]);
      for (const sha256 of missing) {
        const raw = rawByHash.get(sha256)!;
        const gz = await gzipBytes(raw);
        const useGzip = gz.byteLength < raw.byteLength;
        const stored = useGzip ? gz : raw;
        const encoding = useGzip ? "gzip" : "identity";
        const r2Key = `backup-blobs/${uid}/${sha256}`;
        await bucket.put(r2Key, stored, {
          httpMetadata: { contentType: "application/octet-stream" },
          customMetadata: { sha256, encoding, sizeBytes: String(raw.byteLength) },
        });
        await blobStore.upsertBlob({
          uid,
          sha256,
          sizeBytes: raw.byteLength,
          storedBytes: stored.byteLength,
          encoding,
          r2Key,
          createdAt: nowIso,
        });
      }

      const manifest: CasManifest = {
        schemaVersion: 2,
        createdAt: nowIso,
        workspaceSha256,
        counts: { notes: exported.notes.length, folders: folders.length, data: exported.data.length },
        folders,
        entries,
      };
      const manifestBytes = encoder.encode(JSON.stringify(manifest));
      const manifestSha = await sha256HexBuffer(manifestBytes);
      const id = makeCronBackupId(now);
      const manifestKey = `backup-manifests/${uid}/${id}.json`;
      const logicalBytes = entries.reduce((sum, e) => sum + e.size, 0);
      const allBlobs = new Map((await blobStore.listBlobs(uid)).map((b) => [b.sha256, b]));
      const uniqueHashes = [...new Set(entries.map((e) => e.sha256))];
      const storedBytes =
        uniqueHashes.reduce((sum, h) => sum + (allBlobs.get(h)?.storedBytes ?? 0), 0) + manifestBytes.byteLength;

      const record: BackupRecord = {
        id,
        uid,
        trigger: "auto",
        createdAt: nowIso,
        sizeBytes: storedBytes,
        sha256: manifestSha,
        workspaceSha256,
        noteCount: manifest.counts.notes,
        folderCount: manifest.counts.folders,
        dataCount: manifest.counts.data,
        r2Key: manifestKey,
        format: "cas",
        logicalBytes,
        manifestKey,
      };

      await bucket.put(manifestKey, manifestBytes, {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { workspaceSha256, trigger: "auto", createdAt: nowIso },
      });
      await store.insert(record);
      await store.setSuccess(uid, nowIso, manifestSha, workspaceSha256);
      await store.releaseLock(uid, holderId);

      const all = await store.list(uid);
      const toPrune = selectBackupsToPrune(all);
      for (const old of toPrune) {
        await bucket.delete(old.r2Key).catch(() => {});
        await store.delete(uid, old.id).catch(() => {});
      }
      if (toPrune.length > 0) {
        await gcOrphanedBlobs(uid, bucket, store, blobStore, log);
      }

      summary.created++;
      log?.({ level: "info", event: "backup_cron_created", uid, id, uploadedBlobs: missing.length, logicalBytes, storedBytes });
    } catch (err) {
      summary.failed++;
      const message = err instanceof Error ? err.message : String(err);
      await store.setFailure(uid, nowIso, message).catch(() => {});
      await store.releaseLock(uid, holderId).catch(() => {});
      log?.({ level: "error", event: "backup_cron_failed", uid, error: message });
    }
  }

  log?.({ level: "info", event: "backup_cron_finished", ...summary });
  return summary;
}
