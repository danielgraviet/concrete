import { describe, expect, it } from "vitest";
import { handleRequest, type Deps } from "../src/app";
import { D1BackupStore } from "../src/backups";
import {
  D1CasBlobStore,
  gzipBytes,
  sha256HexBuffer,
  type CasManifest,
} from "../src/backupsV2";
import { exportWorkspaceFromFirestore, runScheduledBackups } from "../src/backupCron";
import { loadConfig } from "../src/config";
import { D1QuotaStore } from "../src/quota";
import { fakeVerifier, makeD1, makeR2 } from "./helpers";

function makeDeps(nowRef: { current: Date }) {
  const { d1 } = makeD1();
  const r2 = makeR2();
  const logs: Array<Record<string, unknown>> = [];
  const store = new D1BackupStore(d1);
  const blobStore = new D1CasBlobStore(d1);
  const deps: Deps = {
    config: loadConfig({
      DB: d1,
      FILES: r2.bucket,
      OPENROUTER_API_KEY: "test",
      FIREBASE_PROJECT_ID: "demo",
      ALLOWED_ORIGINS: "https://app.useconcrete.app",
    }),
    verifyToken: fakeVerifier,
    quota: new D1QuotaStore(d1),
    upstream: { apiKey: "test", appUrl: "", fetch: async () => new Response() },
    backups: { bucket: r2.bucket, store, blobStore },
    now: () => nowRef.current,
    log: (entry) => logs.push(entry),
  };
  return { deps, d1, r2, store, blobStore, logs };
}

describe("Vault Backups v2 (CAS + dedup + GC)", () => {
  it("deduplicates unchanged blobs across snapshots, rejects incomplete commits, and GCs orphaned blobs", async () => {
    const nowRef = { current: new Date("2026-12-31T10:00:00.000Z") };
    const { deps, r2 } = makeDeps(nowRef);
    const auth = { authorization: "Bearer good:alice" };
    const enc = new TextEncoder();

    const sharedBytes = enc.encode("shared note ".repeat(40));
    const v1Bytes = enc.encode("version one content");
    const v2Bytes = enc.encode("version two content");
    const sharedHash = await sha256HexBuffer(sharedBytes);
    const v1Hash = await sha256HexBuffer(v1Bytes);
    const v2Hash = await sha256HexBuffer(v2Bytes);

    const acquire = async (holderId: string) => {
      const res = await handleRequest(
        new Request("https://api.test/v1/backups/lock", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ holderId, trigger: "manual" }),
        }),
        deps,
      );
      expect(res.status).toBe(200);
    };

    const uploadBlob = async (holderId: string, sha256: string, raw: Uint8Array, gzip = false) => {
      const body = gzip ? await gzipBytes(raw) : raw;
      return handleRequest(
        new Request(`https://api.test/v1/backups/v2/blobs/${sha256}`, {
          method: "PUT",
          headers: {
            ...auth,
            "content-type": "application/octet-stream",
            "x-backup-holder": holderId,
            "x-backup-encoding": gzip ? "gzip" : "identity",
          },
          body,
        }),
        deps,
      );
    };

    // Snapshot 1: missing reports both blobs.
    await acquire("h1");
    const m1Res = await handleRequest(
      new Request("https://api.test/v1/backups/v2/missing", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ sha256s: [sharedHash, v1Hash] }),
      }),
      deps,
    );
    expect(await m1Res.json()).toEqual({ missing: [sharedHash, v1Hash] });

    // Committing before blobs exist fails loud with 400 missing_blobs.
    const manifest1: CasManifest = {
      schemaVersion: 2,
      createdAt: nowRef.current.toISOString(),
      workspaceSha256: "a".repeat(64),
      counts: { notes: 2, folders: 0, data: 0 },
      folders: [],
      entries: [
        { zipPath: "Shared.md", sourcePath: "Shared.md", kind: "note", size: sharedBytes.byteLength, sha256: sharedHash },
        { zipPath: "Changing.md", sourcePath: "Changing.md", kind: "note", size: v1Bytes.byteLength, sha256: v1Hash },
      ],
    };
    const badCommit = await handleRequest(
      new Request("https://api.test/v1/backups/v2/commit", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ holderId: "h1", trigger: "manual", manifest: manifest1 }),
      }),
      deps,
    );
    expect(badCommit.status).toBe(400);

    // Upload gzipped shared blob + raw v1 blob and commit snapshot 1.
    expect((await uploadBlob("h1", sharedHash, sharedBytes, true)).status).toBe(200);
    expect((await uploadBlob("h1", v1Hash, v1Bytes, false)).status).toBe(200);
    const c1 = await handleRequest(
      new Request("https://api.test/v1/backups/v2/commit", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ holderId: "h1", trigger: "manual", manifest: manifest1 }),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const snap1 = (await c1.json()) as { backup: { id: string; format: string } };
    expect(snap1.backup.format).toBe("cas");

    // Snapshot 2 (next UTC day so GFS keeps both snapshots): only v2Hash is reported missing (sharedHash deduplicated!).
    nowRef.current = new Date("2027-01-01T11:00:00.000Z");
    await acquire("h2");
    const m2Res = await handleRequest(
      new Request("https://api.test/v1/backups/v2/missing", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ sha256s: [sharedHash, v2Hash] }),
      }),
      deps,
    );
    expect(await m2Res.json()).toEqual({ missing: [v2Hash] });

    expect((await uploadBlob("h2", v2Hash, v2Bytes, false)).status).toBe(200);
    const manifest2: CasManifest = {
      schemaVersion: 2,
      createdAt: nowRef.current.toISOString(),
      workspaceSha256: "b".repeat(64),
      counts: { notes: 2, folders: 0, data: 0 },
      folders: [],
      entries: [
        { zipPath: "RenamedShared.md", sourcePath: "RenamedShared.md", kind: "note", size: sharedBytes.byteLength, sha256: sharedHash },
        { zipPath: "Changing.md", sourcePath: "Changing.md", kind: "note", size: v2Bytes.byteLength, sha256: v2Hash },
      ],
    };
    const c2 = await handleRequest(
      new Request("https://api.test/v1/backups/v2/commit", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ holderId: "h2", trigger: "auto", manifest: manifest2 }),
      }),
      deps,
    );
    expect(c2.status).toBe(201);
    const snap2 = (await c2.json()) as { backup: { id: string } };

    // Raw v1 download route redirects callers to v2.
    const rawDl = await handleRequest(
      new Request(`https://api.test/v1/backups/${snap1.backup.id}`, { headers: auth }),
      deps,
    );
    expect(rawDl.status).toBe(409);

    // Stats report dedup savings across both snapshots.
    const listRes = await handleRequest(new Request("https://api.test/v1/backups", { headers: auth }), deps);
    const listed = (await listRes.json()) as { stats: { blobCount: number; savedBytes: number } };
    expect(listed.stats.blobCount).toBe(3);
    expect(listed.stats.savedBytes).toBeGreaterThan(0);

    // Deleting snapshot 1 GCs ONLY v1Hash; sharedHash and v2Hash stay intact for snapshot 2!
    const del = await handleRequest(
      new Request(`https://api.test/v1/backups/${snap1.backup.id}`, { method: "DELETE", headers: auth }),
      deps,
    );
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ ok: true, gcCount: 1 });
    expect(r2.store.has(`backup-blobs/alice/${v1Hash}`)).toBe(false);
    expect(r2.store.has(`backup-blobs/alice/${sharedHash}`)).toBe(true);
    expect(r2.store.has(`backup-blobs/alice/${v2Hash}`)).toBe(true);

    // Manifest 2 is still readable.
    const mf2 = await handleRequest(
      new Request(`https://api.test/v1/backups/v2/${snap2.backup.id}/manifest`, { headers: auth }),
      deps,
    );
    expect(mf2.status).toBe(200);
    expect(await mf2.json()).toEqual(manifest2);
  });
});

describe("scheduled cron backups", () => {
  it("skips cleanly when BACKUP_SERVICE_ACCOUNT is unset", async () => {
    const nowRef = { current: new Date("2026-12-31T03:00:00.000Z") };
    const { d1, r2, store, blobStore, logs } = makeDeps(nowRef);
    const res = await runScheduledBackups({
      db: d1,
      bucket: r2.bucket,
      store,
      blobStore,
      projectId: "demo",
      log: (e) => logs.push(e),
    });
    expect(res.skipped).toBe(true);
    expect(logs.some((l) => l.event === "backup_cron_skipped_no_credentials")).toBe(true);
  });

  it("backs up due users incrementally, skips unchanged runs, and skips locked users", async () => {
    const nowRef = { current: new Date("2026-12-31T03:00:00.000Z") };
    const { d1, r2, store, blobStore } = makeDeps(nowRef);

    // Seed two users in usage table.
    await d1.prepare("INSERT INTO usage (uid, period, used, updated_at) VALUES ('u1', '2026-12', 1, '2026-12-30T00:00:00Z')").run();
    await d1.prepare("INSERT INTO usage (uid, period, used, updated_at) VALUES ('u2', '2026-12', 1, '2026-12-30T00:00:00Z')").run();
    // Lock u2 as if a manual backup is in flight.
    await store.acquireLock(
      "u2",
      { holderId: "manual-1", trigger: "manual", startedAt: nowRef.current.toISOString(), expiresAt: "2026-12-31T03:05:00.000Z" },
      nowRef.current.toISOString(),
    );

    let noteBody = "hello world";
    const run1 = await runScheduledBackups({
      db: d1,
      bucket: r2.bucket,
      store,
      blobStore,
      projectId: "demo",
      exportUser: async () => ({
        notes: [{ path: "A.md", body: noteBody }],
        folders: [],
        data: [],
      }),
      now: () => nowRef.current,
    });
    expect(run1).toMatchObject({ skipped: false, checked: 2, created: 1, locked: 1, failed: 0 });

    // Advance 25h with identical content -> skipped as unchanged.
    nowRef.current = new Date("2027-01-01T04:00:00.000Z");
    await store.releaseLock("u2", "manual-1");
    const run2 = await runScheduledBackups({
      db: d1,
      bucket: r2.bucket,
      store,
      blobStore,
      projectId: "demo",
      exportUser: async (uid) => ({
        notes: [{ path: "A.md", body: uid === "u1" ? noteBody : "u2 note" }],
        folders: [],
        data: [],
      }),
      now: () => nowRef.current,
    });
    expect(run2).toMatchObject({ checked: 2, created: 1, unchanged: 1, failed: 0 });

    // Advance 25h with u1 changed -> creates new CAS snapshot.
    nowRef.current = new Date("2027-01-02T05:00:00.000Z");
    noteBody = "hello world v2";
    const run3 = await runScheduledBackups({
      db: d1,
      bucket: r2.bucket,
      store,
      blobStore,
      projectId: "demo",
      exportUser: async (uid) => ({
        notes: [{ path: "A.md", body: uid === "u1" ? noteBody : "u2 note" }],
        folders: [],
        data: [],
      }),
      now: () => nowRef.current,
    });
    expect(run3).toMatchObject({ checked: 2, created: 1, unchanged: 1, failed: 0 });
  });

  it("reassembles chunked append-only data docs from Firestore REST", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/notes")) {
        return Response.json({
          documents: [{ fields: { path: { stringValue: "Note.md" }, body: { stringValue: "# Hi" } } }],
        });
      }
      if (url.includes("/folders")) {
        return Response.json({
          documents: [{ fields: { path: { stringValue: "Empty" } } }],
        });
      }
      return Response.json({
        documents: [
          { fields: { key: { stringValue: ".vault/srs-log.jsonl" }, text: { stringValue: "line1\n" }, part: { integerValue: "0" } } },
          { fields: { key: { stringValue: ".vault/srs-log.jsonl" }, text: { stringValue: "line2\n" } } },
        ],
      });
    };
    const exported = await exportWorkspaceFromFirestore({
      projectId: "demo",
      accessToken: "tok",
      uid: "u1",
      fetchImpl: mockFetch,
    });
    expect(exported).toEqual({
      notes: [{ path: "Note.md", body: "# Hi" }],
      folders: ["Empty"],
      data: [{ key: ".vault/srs-log.jsonl", text: "line1\nline2\n" }],
    });
  });
});
