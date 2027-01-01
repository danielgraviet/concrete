import { describe, expect, it } from "vitest";
import { handleRequest, type Deps } from "../src/app";
import { D1BackupStore, selectBackupsToPrune, type BackupRecord } from "../src/backups";
import { loadConfig } from "../src/config";
import { D1QuotaStore } from "../src/quota";
import { fakeVerifier, makeD1, makeR2 } from "./helpers";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function makeDeps(nowRef: { current: Date }) {
  const { d1 } = makeD1();
  const r2 = makeR2();
  const logs: Array<Record<string, unknown>> = [];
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
    backups: { bucket: r2.bucket, store: new D1BackupStore(d1) },
    now: () => nowRef.current,
    log: (entry) => logs.push(entry),
  };
  return { deps, r2, logs };
}

describe("selectBackupsToPrune (GFS)", () => {
  it("keeps the newest snapshot for up to 7 daily, 4 weekly, and 3 monthly buckets", () => {
    const records: BackupRecord[] = [];
    // 45 consecutive days: 2026-11-17 through 2026-12-31
    for (let i = 0; i < 45; i++) {
      const d = new Date(Date.UTC(2026, 10, 17 + i, 12, 0, 0));
      records.push({
        id: `bk_${i}`,
        uid: "u1",
        trigger: "auto",
        createdAt: d.toISOString(),
        sizeBytes: 100,
        sha256: "a".repeat(64),
        workspaceSha256: "b".repeat(64),
        noteCount: 1,
        folderCount: 0,
        dataCount: 0,
        r2Key: `backups/u1/bk_${i}.zip`,
      });
    }
    const prune = selectBackupsToPrune(records);
    const kept = records.filter((r) => !prune.some((p) => p.id === r.id));
    expect(kept.length).toBeGreaterThanOrEqual(7);
    expect(kept.length).toBeLessThanOrEqual(14);
    expect(kept.some((r) => r.id === "bk_44")).toBe(true); // newest always kept
    expect(prune.length).toBeGreaterThan(30);
  });
});

describe("/v1/backups routes", () => {
  it("handles lease lock conflicts, expired lock takeover, upload, isolation, download, and delete", async () => {
    const nowRef = { current: new Date("2026-12-31T12:00:00.000Z") };
    const { deps, r2, logs } = makeDeps(nowRef);
    const auth = { authorization: "Bearer good:alice" };

    // Unauthenticated rejected.
    const unauth = await handleRequest(new Request("https://api.test/v1/backups"), deps);
    expect(unauth.status).toBe(401);

    // CORS preflight allows custom x-backup-* headers.
    const preflight = await handleRequest(
      new Request("https://api.test/v1/backups", {
        method: "OPTIONS",
        headers: { origin: "https://app.useconcrete.app" },
      }),
      deps,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("x-backup-workspace-sha256");

    // Acquire lock.
    const lock1 = await handleRequest(
      new Request("https://api.test/v1/backups/lock", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ holderId: "h1", trigger: "manual" }),
      }),
      deps,
    );
    expect(lock1.status).toBe(200);

    // Competing lock returns 409.
    const conflict = await handleRequest(
      new Request("https://api.test/v1/backups/lock", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ holderId: "h2", trigger: "auto" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    // Advance past lease TTL -> h2 can take over.
    nowRef.current = new Date("2026-12-31T12:05:00.000Z");
    const steal = await handleRequest(
      new Request("https://api.test/v1/backups/lock", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ holderId: "h2", trigger: "manual" }),
      }),
      deps,
    );
    expect(steal.status).toBe(200);

    // Bad checksum fails loud and releases lock.
    const zipBytes = new Uint8Array([80, 75, 3, 4, 1, 2, 3]);
    const badUpload = await handleRequest(
      new Request("https://api.test/v1/backups", {
        method: "POST",
        headers: {
          ...auth,
          "content-type": "application/zip",
          "x-backup-holder": "h2",
          "x-backup-trigger": "manual",
          "x-backup-sha256": "0".repeat(64),
          "x-backup-workspace-sha256": "1".repeat(64),
        },
        body: zipBytes,
      }),
      deps,
    );
    expect(badUpload.status).toBe(400);
    expect(logs.some((l) => l.event === "backup_checksum_mismatch")).toBe(true);

    // Re-acquire and upload valid archive.
    await handleRequest(
      new Request("https://api.test/v1/backups/lock", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ holderId: "h3", trigger: "manual" }),
      }),
      deps,
    );
    const sha = await sha256Hex(zipBytes);
    const wsSha = "f".repeat(64);
    const okUpload = await handleRequest(
      new Request("https://api.test/v1/backups", {
        method: "POST",
        headers: {
          ...auth,
          "content-type": "application/zip",
          "x-backup-holder": "h3",
          "x-backup-trigger": "manual",
          "x-backup-sha256": sha,
          "x-backup-workspace-sha256": wsSha,
          "x-backup-notes": "5",
          "x-backup-folders": "2",
          "x-backup-data": "3",
        },
        body: zipBytes,
      }),
      deps,
    );
    expect(okUpload.status).toBe(201);
    const created = (await okUpload.json()) as { backup: { id: string; workspaceSha256: string } };
    expect(created.backup.workspaceSha256).toBe(wsSha);
    // Stored under backups/<uid>/, never under users/<uid>/
    expect([...r2.store.keys()][0]).toMatch(/^backups\/alice\/bk_.*\.zip$/);

    // List reflects status + workspaceSha256.
    const listRes = await handleRequest(new Request("https://api.test/v1/backups", { headers: auth }), deps);
    const listed = (await listRes.json()) as { backups: Array<{ id: string }>; status: { lastStatus: string; lastWorkspaceSha256: string } };
    expect(listed.backups).toHaveLength(1);
    expect(listed.status.lastStatus).toBe("ok");
    expect(listed.status.lastWorkspaceSha256).toBe(wsSha);

    // Download returns exact bytes + checksum header.
    const dl = await handleRequest(
      new Request(`https://api.test/v1/backups/${created.backup.id}`, { headers: auth }),
      deps,
    );
    expect(dl.status).toBe(200);
    expect(dl.headers.get("x-backup-sha256")).toBe(sha);
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(zipBytes);

    // Another user cannot access Alice's backup.
    const bobDl = await handleRequest(
      new Request(`https://api.test/v1/backups/${created.backup.id}`, { headers: { authorization: "Bearer good:bob" } }),
      deps,
    );
    expect(bobDl.status).toBe(404);

    // Delete removes both metadata and R2 blob.
    const del = await handleRequest(
      new Request(`https://api.test/v1/backups/${created.backup.id}`, { method: "DELETE", headers: auth }),
      deps,
    );
    expect(del.status).toBe(200);
    expect(r2.store.size).toBe(0);
  });
});
