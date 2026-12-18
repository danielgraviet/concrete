import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/app";
import { createUnifiedVerifier, AuthError } from "../src/auth";
import { FirestoreClient } from "../src/firestore";
import { API_TOKENS_COLLECTION, FirestoreTokenStore, MemoryTokenStore, PAT_PREFIX, sha256Hex } from "../src/tokens";
import { ALL_SCOPES } from "../src/scopes";
import { apiRequest, FAKE_API_BASE, FakeVaultRepo, makeConfig, makeFakeFirestore, TEST_PROJECT } from "./helpers";

describe("TokenStore (Memory + Firestore)", () => {
  for (const kind of ["memory", "firestore"] as const) {
    it(`${kind}: creates, verifies, lists, expires, and revokes PATs without storing plaintext`, async () => {
      const fake = makeFakeFirestore();
      const store =
        kind === "memory"
          ? new MemoryTokenStore()
          : new FirestoreTokenStore(new FirestoreClient({ projectId: TEST_PROJECT, apiBase: FAKE_API_BASE, fetchImpl: fake.fetch }));
      const t0 = Date.parse("2026-12-18T12:00:00.000Z");

      const created = await store.create({
        uid: "alice",
        label: "codex-cli",
        scopes: ["read", "signals"],
        expiresInDays: 7,
        now: t0,
      });
      expect(created.token.startsWith(PAT_PREFIX)).toBe(true);
      expect(created.scopes).toEqual(["read", "signals"]);

      if (kind === "firestore") {
        // Plaintext token must never appear in any stored Firestore doc.
        const storedDocs = [...fake.docs.entries()].filter(([k]) => k.startsWith(`${API_TOKENS_COLLECTION}/`));
        expect(storedDocs).toHaveLength(1);
        const hash = await sha256Hex(created.token);
        expect(storedDocs[0][0]).toBe(`${API_TOKENS_COLLECTION}/${hash}`);
        expect(JSON.stringify(storedDocs[0][1])).not.toContain(created.token);
      }

      const ok = await store.verify(created.token, t0 + 1000);
      expect(ok).toEqual({ uid: "alice", scopes: ["read", "signals"], authMethod: "pat", tokenId: created.id });

      // Expired check
      expect(await store.verify(created.token, t0 + 8 * 86_400_000)).toBeNull();

      // List returns metadata only (no plaintext token)
      const list = await store.list("alice");
      expect(list).toHaveLength(1);
      expect(list[0].label).toBe("codex-cli");
      expect("token" in list[0]).toBe(false);
      expect(await store.list("bob")).toEqual([]);

      // Wrong uid cannot revoke alice's token
      expect(await store.revoke("bob", created.id, t0 + 2000)).toBe(false);
      expect(await store.verify(created.token, t0 + 2000)).not.toBeNull();

      // Owner revoke takes effect immediately
      expect(await store.revoke("alice", created.id, t0 + 3000)).toBe(true);
      expect(await store.verify(created.token, t0 + 3000)).toBeNull();
    });
  }
});

describe("/v1/tokens routes and scope enforcement", () => {
  it("allows admin (Firebase) to create/list/revoke PATs and blocks PATs from escalating privileges", async () => {
    const repo = new FakeVaultRepo();
    const tokenStore = new MemoryTokenStore();
    const verifyFirebase = async (token: string) => {
      if (token === "fb:alice") return { uid: "alice", scopes: ALL_SCOPES, authMethod: "firebase" as const };
      throw new AuthError("bad firebase token");
    };
    const verifyToken = createUnifiedVerifier({
      verifyFirebase,
      verifyPat: (t) => tokenStore.verify(t),
    });
    const deps = {
      config: makeConfig(),
      verifyToken,
      verifyFirebase,
      openRepo: () => repo as never,
      tokenStore,
    };

    const createRes = await handleRequest(
      apiRequest("POST", "/v1/tokens", {
        token: "fb:alice",
        body: { label: "claude-desktop", scopes: ["read", "admin"] }, // admin must be stripped!
      }),
      deps,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; token: string; scopes: string[] };
    expect(created.scopes).toEqual(["read"]);

    // Read-only PAT can read notes, cannot write notes, cannot log signals, cannot mint PATs.
    expect((await handleRequest(apiRequest("GET", "/v1/notes", { token: created.token }), deps)).status).toBe(200);
    expect((await handleRequest(apiRequest("PUT", "/v1/notes/A.md", { token: created.token, body: { body: "hi" } }), deps)).status).toBe(403);
    expect((await handleRequest(apiRequest("POST", "/v1/signals", { token: created.token, body: { topic: "X", summary: "Y" } }), deps)).status).toBe(403);
    expect((await handleRequest(apiRequest("POST", "/v1/tokens", { token: created.token, body: { label: "evil" } }), deps)).status).toBe(403);
    expect((await handleRequest(apiRequest("GET", "/v1/tokens", { token: created.token }), deps)).status).toBe(403);

    // Revoke via Firebase ID token invalidates PAT immediately.
    const revokeRes = await handleRequest(apiRequest("DELETE", `/v1/tokens/${created.id}`, { token: "fb:alice" }), deps);
    expect(revokeRes.status).toBe(200);
    const afterRevoke = await handleRequest(apiRequest("GET", "/v1/notes", { token: created.token }), deps);
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  });
});
