import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { handleRequest } from "../src/app";
import type { Env } from "../src/config";
import { metrics } from "../src/metrics";
import { makeDeps, makeD1 } from "./helpers";

it("checks the verified owner before reading metrics", async () => {
  const { deps } = makeDeps();
  const read = vi.fn(async () => ({ users: [] }));
  const owner = "owner@example.com";
  const request = (verifiedEmail?: string, path = "") => handleRequest(
    new Request("https://p/v1/metrics" + path, { headers: { authorization: "Bearer test" } }),
    { ...deps, metrics: read, ownerEmailHash: createHash("sha256").update(owner).digest("hex"),
      verifyToken: async () => ({ uid: "same", verifiedEmail }) });
  expect((await handleRequest(new Request("https://p/v1/metrics"), deps)).status).toBe(401);
  expect((await request()).status).toBe(403);
  expect((await request("other@example.com")).status).toBe(403);
  expect(await (await request(owner, "/access")).json()).toEqual({ allowed: true });
  expect(read).not.toHaveBeenCalled();
  const result = await request(owner);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(read).toHaveBeenCalledOnce();
});

it("separates monthly usage, lifetime requests and storage-only users", async () => {
  const { d1, sqlite } = makeD1();
  sqlite.exec(`INSERT INTO usage VALUES ('a','2026-11',3,'',1), ('a','2026-12',2,'',0.5);
    INSERT INTO storage_usage VALUES ('b',1024,'');`);
  const result = await metrics({ DB: d1 } as Env, "2026-12");
  expect(result.registered).toBeNull();
  expect(result.users).toEqual(expect.arrayContaining([
    expect.objectContaining({ uid: "a", requests: 2, lifetime: 5, cost: 0.5 }),
    expect.objectContaining({ uid: "b", requests: 0, bytes: 1024 }),
  ]));
});

it("includes inactive accounts across directory pages and only exposes selected fields", async () => {
  const { d1, sqlite } = makeD1();
  sqlite.exec("INSERT INTO usage VALUES ('a','2026-12',2,'',0.5)");
  const { generateKeyPairSync } = await import("node:crypto");
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const secret = JSON.stringify({
    client_email: "reader@example.com",
    private_key: key.export({ type: "pkcs8", format: "pem" }),
  });
  const mock = vi.fn()
    .mockResolvedValueOnce(Response.json({ access_token: "test" }))
    .mockResolvedValueOnce(Response.json({ users: [{ localId: "a", email: "a@example.com" }], nextPageToken: "next" }))
    .mockResolvedValueOnce(Response.json({ users: [{ localId: "b", phoneNumber: "private" }] }));
  vi.stubGlobal("fetch", mock);
  try {
    const result = await metrics({ DB: d1, FIREBASE_PROJECT_ID: "test", METRICS_SERVICE_ACCOUNT: secret } as Env, "2026-12");
    expect(result.registered).toBe(2);
    expect(result.users[0]).toMatchObject({ email: "a@example.com", requests: 2 });
    expect(result.users[1]).toMatchObject({ uid: "b", requests: 0 });
    expect(result.users[1]).not.toHaveProperty("phoneNumber");
    expect(mock.mock.calls[2][0].searchParams.get("nextPageToken")).toBe("next");
  } finally {
    vi.unstubAllGlobals();
  }
});
