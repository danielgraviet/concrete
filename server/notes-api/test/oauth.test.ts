import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/app";
import { AuthError, createUnifiedVerifier } from "../src/auth";
import { createOAuthAccessVerifier, FirestoreOAuthStore, MemoryOAuthStore } from "../src/oauth";
import { FirestoreClient } from "../src/firestore";
import { sha256Base64Url } from "../src/tokens";
import { ALL_SCOPES } from "../src/scopes";
import { FAKE_API_BASE, FakeVaultRepo, makeConfig, makeFakeFirestore, TEST_PROJECT } from "./helpers";

function makeOAuthHarness(storeKind: "memory" | "firestore" = "memory") {
  let nowMs = Date.parse("2026-12-18T12:00:00.000Z");
  const repo = new FakeVaultRepo();
  const fakeFs = makeFakeFirestore();
  const oauthStore =
    storeKind === "memory"
      ? new MemoryOAuthStore()
      : new FirestoreOAuthStore(new FirestoreClient({ projectId: TEST_PROJECT, apiBase: FAKE_API_BASE, fetchImpl: fakeFs.fetch }));
  const verifyFirebase = async (token: string) => {
    if (token === "fb:alice") return { uid: "alice", scopes: ALL_SCOPES, authMethod: "firebase" as const };
    throw new AuthError("invalid firebase token");
  };
  const verifyToken = createUnifiedVerifier({
    verifyFirebase,
    verifyOAuth: createOAuthAccessVerifier(oauthStore, () => nowMs),
  });
  const deps = {
    config: makeConfig({ publicUrl: "https://api.concrete.test" }),
    verifyToken,
    verifyFirebase,
    openRepo: () => repo as never,
    oauthStore,
    now: () => nowMs,
  };
  return { deps, repo, oauthStore, advance: (ms: number) => { nowMs += ms; } };
}

describe("OAuth 2.1 + PKCE + Dynamic Client Registration", () => {
  for (const kind of ["memory", "firestore"] as const) {
    it(`${kind}: runs full discovery → register → authorize → PKCE exchange → refresh rotation → revoke`, async () => {
      const { deps, advance } = makeOAuthHarness(kind);

      // 1. Protected Resource & Authorization Server Metadata
      const prm = await handleRequest(new Request("https://api.concrete.test/.well-known/oauth-protected-resource"), deps);
      expect(prm.status).toBe(200);
      expect(await prm.json()).toMatchObject({
        resource: "https://api.concrete.test/mcp",
        authorization_servers: ["https://api.concrete.test"],
      });

      const asMeta = await handleRequest(new Request("https://api.concrete.test/.well-known/oauth-authorization-server"), deps);
      expect(asMeta.status).toBe(200);
      expect(await asMeta.json()).toMatchObject({
        issuer: "https://api.concrete.test",
        code_challenge_methods_supported: ["S256"],
        registration_endpoint: "https://api.concrete.test/oauth/register",
      });

      // 2. Dynamic Client Registration (rejects insecure http non-localhost URI)
      const badReg = await handleRequest(
        new Request("https://api.concrete.test/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_name: "Evil", redirect_uris: ["http://evil.example/cb"] }),
        }),
        deps,
      );
      expect(badReg.status).toBe(400);

      const regRes = await handleRequest(
        new Request("https://api.concrete.test/oauth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: 'ChatGPT <script>alert(1)</script>',
            redirect_uris: ["https://chatgpt.com/aip/oauth/callback"],
          }),
        }),
        deps,
      );
      expect(regRes.status).toBe(201);
      const client = (await regRes.json()) as { client_id: string };

      // 3. Authorization GET returns consent HTML with escaped client name
      const verifier = "v".repeat(48);
      const challenge = await sha256Base64Url(verifier);
      const authUrl = new URL("https://api.concrete.test/oauth/authorize");
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", client.client_id);
      authUrl.searchParams.set("redirect_uri", "https://chatgpt.com/aip/oauth/callback");
      authUrl.searchParams.set("scope", "read signals");
      authUrl.searchParams.set("state", "xyz123");
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");

      const consent = await handleRequest(new Request(authUrl.toString()), deps);
      expect(consent.status).toBe(200);
      const html = await consent.text();
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;");

      const app = await handleRequest(new Request(authUrl), { ...deps, supportsConsent: async () => true });
      expect(app.status).toBe(302);
      const connect = new URL(app.headers.get("location")!);
      expect(connect.pathname).toBe("/connect");
      expect(connect.search).toBe("");
      expect(new URLSearchParams(connect.hash.slice(1)).get("state")).toBe("xyz123");
      const review = await handleRequest(new Request(authUrl, { headers: { accept: "application/json" } }), deps);
      expect(await review.json()).toMatchObject({ scopes: ["read", "signals"], redirectUri: "https://chatgpt.com/aip/oauth/callback" });
      const defaults = new URL(authUrl);
      defaults.searchParams.delete("scope");
      const preview = await handleRequest(new Request(defaults, { headers: { accept: "application/json" } }), deps);
      expect(await preview.json()).toMatchObject({ scopes: ["read"] });

      // 4. Approve via POST (form-encoded, returning 302 with code & state)
      const approveBody = new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: "https://chatgpt.com/aip/oauth/callback",
        scope: "read signals",
        state: "xyz123",
        code_challenge: challenge,
        code_challenge_method: "S256",
        id_token: "fb:alice",
        decision: "approve",
      });
      const approved = await handleRequest(
        new Request("https://api.concrete.test/oauth/authorize", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: approveBody.toString(),
        }),
        deps,
      );
      expect(approved.status).toBe(302);
      const cbUrl = new URL(approved.headers.get("location")!);
      expect(cbUrl.searchParams.get("state")).toBe("xyz123");
      const code = cbUrl.searchParams.get("code")!;

      // 5. Wrong PKCE verifier consumes code and fails
      const badToken = await handleRequest(
        new Request("https://api.concrete.test/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: "https://chatgpt.com/aip/oauth/callback",
            client_id: client.client_id,
            code_verifier: "wrong-verifier",
          }).toString(),
        }),
        deps,
      );
      expect(badToken.status).toBe(400);

      // Reusing consumed code also fails
      const replay = await handleRequest(
        new Request("https://api.concrete.test/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: "https://chatgpt.com/aip/oauth/callback",
            client_id: client.client_id,
            code_verifier: verifier,
          }).toString(),
        }),
        deps,
      );
      expect(replay.status).toBe(400);

      // Fresh code + valid PKCE verifier succeeds
      const freshApprove = await handleRequest(
        new Request("https://api.concrete.test/oauth/authorize", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: approveBody.toString(),
        }),
        deps,
      );
      const freshCode = ((await freshApprove.json()) as { code: string }).code;

      const tokenRes = await handleRequest(
        new Request("https://api.concrete.test/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: freshCode,
            redirect_uri: "https://chatgpt.com/aip/oauth/callback",
            client_id: client.client_id,
            code_verifier: verifier,
          }).toString(),
        }),
        deps,
      );
      expect(tokenRes.status).toBe(200);
      const pair1 = (await tokenRes.json()) as { access_token: string; refresh_token: string; scope: string };
      expect(pair1.scope).toBe("read signals");

      // Access token works for read/signals and is blocked from write
      expect((await handleRequest(new Request("https://api.concrete.test/v1/notes", {
        headers: { authorization: `Bearer ${pair1.access_token}` },
      }), deps)).status).toBe(200);
      expect((await handleRequest(new Request("https://api.concrete.test/v1/notes/X.md", {
        method: "PUT",
        headers: { authorization: `Bearer ${pair1.access_token}`, "content-type": "application/json" },
        body: JSON.stringify({ body: "# X" }),
      }), deps)).status).toBe(403);

      // 6. Access token expires after 1h; refresh rotates and invalidates old refresh token
      advance(3601 * 1000);
      expect((await handleRequest(new Request("https://api.concrete.test/v1/notes", {
        headers: { authorization: `Bearer ${pair1.access_token}` },
      }), deps)).status).toBe(401);

      const refreshRes = await handleRequest(
        new Request("https://api.concrete.test/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: pair1.refresh_token,
            client_id: client.client_id,
          }).toString(),
        }),
        deps,
      );
      expect(refreshRes.status).toBe(200);
      const pair2 = (await refreshRes.json()) as { access_token: string; refresh_token: string };

      // Old refresh token is now revoked
      const reusedRefresh = await handleRequest(
        new Request("https://api.concrete.test/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: pair1.refresh_token,
            client_id: client.client_id,
          }).toString(),
        }),
        deps,
      );
      expect(reusedRefresh.status).toBe(400);

      // New access token works until revoked
      expect((await handleRequest(new Request("https://api.concrete.test/v1/notes", {
        headers: { authorization: `Bearer ${pair2.access_token}` },
      }), deps)).status).toBe(200);

      await handleRequest(
        new Request("https://api.concrete.test/oauth/revoke", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: pair2.access_token }).toString(),
        }),
        deps,
      );
      expect((await handleRequest(new Request("https://api.concrete.test/v1/notes", {
        headers: { authorization: `Bearer ${pair2.access_token}` },
      }), deps)).status).toBe(401);
    });
  }
});
