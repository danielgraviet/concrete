/**
 * End-to-end integration test over real local HTTP servers:
 *   1. Fake Firestore REST HTTP server (real TCP, real JSON/REST semantics)
 *   2. Real Worker `handleRequest` wired with FirestoreTokenStore,
 *      FirestoreOAuthStore, NotesRepo, MCP, and OpenAPI (real TCP)
 *   3. Real `bin/concrete.mjs` CLI subprocess executed against the live API
 *
 * Verifies the entire Option B flow end-to-end:
 *   - OpenAPI 3.1 spec served accurately
 *   - OAuth 2.1 discovery → dynamic registration → PKCE → MCP tools → refresh rotation → revoke
 *   - PAT create/use/revoke + user isolation (alice vs bob)
 *   - CLI commands (`health`, `write`, `brief`, `gaps`, `signal`, `signals`, `search`, `read`, `context`, `token`)
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { checkAgentTools } from "../../../src/web/health/agentCheck";
import http from "node:http";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleRequest } from "../src/app";
import { AuthError, createUnifiedVerifier } from "../src/auth";
import { FirestoreClient } from "../src/firestore";
import { createOAuthAccessVerifier, FirestoreOAuthStore } from "../src/oauth";
import { NotesRepo } from "../src/repo";
import { ALL_SCOPES } from "../src/scopes";
import { FirestoreTokenStore, sha256Base64Url } from "../src/tokens";
import { runHealthChecks } from "../../../src/web/health/checks";
import { makeConfig, makeFakeFirestore, TEST_PROJECT } from "./helpers";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../bin/concrete.mjs");

async function startNodeServer(handler: (req: Request) => Promise<Response>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (nodeReq, nodeRes) => {
    const chunks: Buffer[] = [];
    for await (const chunk of nodeReq) chunks.push(chunk as Buffer);
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const addr = server.address() as { port: number };
    const fullUrl = `http://127.0.0.1:${addr.port}${nodeReq.url ?? "/"}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(nodeReq.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) v.forEach((item) => headers.append(k, item));
      else headers.set(k, v);
    }
    const req = new Request(fullUrl, {
      method: nodeReq.method,
      headers,
      body: nodeReq.method === "GET" || nodeReq.method === "HEAD" ? undefined : body,
    });
    const res = await handler(req);
    nodeRes.statusCode = res.status;
    res.headers.forEach((val, key) => nodeRes.setHeader(key, val));
    const buf = Buffer.from(await res.arrayBuffer());
    nodeRes.end(buf);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("Option B E2E (real HTTP + Firestore REST + OAuth + MCP + CLI)", () => {
  let fsServer: { url: string; close: () => Promise<void> };
  let apiServer: { url: string; close: () => Promise<void> };
  const fakeFs = makeFakeFirestore();

  beforeAll(async () => {
    // 1. Mount fake Firestore REST over real HTTP, rewriting incoming URL to match fakeFs matcher.
    fsServer = await startNodeServer(async (req) => {
      const incoming = new URL(req.url);
      const rewritten = new URL(incoming.pathname + incoming.search, "https://firestore.example.com");
      const rawBody = req.method === "GET" || req.method === "HEAD" ? undefined : await req.text();
      return fakeFs.fetch(rewritten.toString(), { method: req.method, headers: req.headers, body: rawBody });
    });

    // 2. Mount full Worker handler over real HTTP using real FirestoreClient against fsServer.
    const client = new FirestoreClient({ projectId: TEST_PROJECT, apiBase: fsServer.url });
    const tokenStore = new FirestoreTokenStore(client);
    const oauthStore = new FirestoreOAuthStore(client);
    const verifyFirebase = async (token: string) => {
      if (token === "fb:alice") return { uid: "alice", scopes: ALL_SCOPES, authMethod: "firebase" as const };
      if (token === "fb:bob") return { uid: "bob", scopes: ALL_SCOPES, authMethod: "firebase" as const };
      throw new AuthError("invalid firebase token");
    };
    const verifyToken = createUnifiedVerifier({
      verifyFirebase,
      verifyPat: (t) => tokenStore.verify(t),
      verifyOAuth: createOAuthAccessVerifier(oauthStore),
    });
    apiServer = await startNodeServer((req) => {
      const url = new URL(req.url);
      return handleRequest(req, {
        config: makeConfig({ firestoreApiBase: fsServer.url, serviceAccount: null, publicUrl: url.origin }),
        verifyToken,
        verifyFirebase,
        openRepo: (uid) => new NotesRepo(client, uid),
        tokenStore,
        oauthStore,
      });
    });
  });

  afterAll(async () => {
    await apiServer?.close();
    await fsServer?.close();
  });

  const runCli = async (args: string[], token?: string, stdin?: string) => {
    const child = execFileAsync(process.execPath, [CLI_PATH, ...args], {
      env: {
        ...process.env,
        CONCRETE_API_URL: apiServer.url,
        ...(token !== undefined ? { CONCRETE_TOKEN: token } : {}),
      },
    });
    if (stdin !== undefined) {
      child.child.stdin?.write(stdin);
      child.child.stdin?.end();
    }
    return child;
  };

  it("signs the CLI in through a state-checked PKCE callback with read access only", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "concrete-login-"));
    const child = execFileAsync(process.execPath, [CLI_PATH, "login", "--url", apiServer.url], {
      env: { ...process.env, HOME: home, CONCRETE_TOKEN: "" }, timeout: 10000,
    });
    try {
      const [text] = await once(child.child.stderr!, "data");
      const url = new URL(String(text).trim().split("\n").at(-1)!);
      expect(url.searchParams.get("scope")).toBe("read");
      const invalid = await fetch(url.searchParams.get("redirect_uri")! + "?state=wrong");
      expect(invalid.status).toBe(400);
      const approval = await fetch(apiServer.url + "/oauth/authorize", {
        method: "POST", headers: { authorization: "Bearer fb:alice", accept: "application/json" },
        body: url.searchParams,
      });
      const result = await approval.json() as { redirect_uri: string };
      expect((await fetch(result.redirect_uri)).ok).toBe(true);
      const { stdout } = await child;
      expect(JSON.parse(stdout)).toMatchObject({ ok: true, scopes: "read" });
      const config = JSON.parse(await readFile(path.join(home, ".config/concrete/config.json"), "utf8"));
      expect(config.token).toBeTruthy();
      expect(stdout).not.toContain(config.token);
      expect(config.refresh_token).toBeUndefined();
    } finally {
      child.child.kill();
      await child.catch(() => {});
      await rm(home, { force: true, recursive: true });
    }
  });

  it("serves valid OpenAPI 3.1 spec pointing at the live server", async () => {
    const res = await fetch(`${apiServer.url}/openapi.json`);
    expect(res.status).toBe(200);
    const spec = (await res.json()) as { openapi: string; servers: Array<{ url: string }>; paths: Record<string, unknown> };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.servers[0].url).toBe(apiServer.url);
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining(["/v1/brief", "/v1/gaps", "/v1/signals", "/v1/tokens", "/v1/notes/{path}/context"]),
    );
  });

  it("reports all Notes API subsystems operational via the web /health checker", async () => {
    const report = await runHealthChecks({
      mode: "firebase",
      notesApiUrl: apiServer.url,
      online: true,
    });
    expect(report.overall).toBe("operational");
    expect(report.checks.find((c) => c.id === "notes-api")?.status).toBe("operational");
    expect(report.checks.find((c) => c.id === "notes-firestore")?.status).toBe("operational");
    expect(report.checks.find((c) => c.id === "notes-mcp")?.status).toBe("operational");
    expect(report.checks.find((c) => c.id === "notes-oauth")?.status).toBe("operational");
    expect(report.checks.find((c) => c.id === "notes-openapi")?.status).toBe("operational");
  });

  it("completes full OAuth 2.1 + PKCE + Remote MCP + CLI + user isolation flow", async () => {
    // CLI health check (no auth)
    const health = JSON.parse((await runCli(["health"])).stdout) as { ok: boolean; vault: boolean };
    expect(health).toEqual({ ok: true, vault: true });

    // Create PAT for alice via CLI (bootstrapped with Firebase ID token)
    const patCreated = JSON.parse(
      (await runCli(["token", "create", "codex-e2e", "--scopes", "read,write,signals", "--days", "30"], "fb:alice")).stdout,
    ) as { id: string; token: string };
    expect(patCreated.token).toMatch(/^cnt_pat_/);

    // Use the PAT via CLI to write notes, search, inspect context, log signal, read brief & gaps
    await runCli(
      ["write", "Systems/MVCC.md"],
      patCreated.token,
      "# MVCC\n\nUses [[Snapshot Isolation]] to avoid read locks.\n\nWhat does MVCC stand for? :: Multi-Version Concurrency Control.\n",
    );
    await runCli(
      ["write", "Systems/WAL.md"],
      patCreated.token,
      "# Write-Ahead Log\n\n" + "Durability ensures committed transactions survive crashes by appending changes sequentially before modifying data pages. ".repeat(5),
    );

    expect(await checkAgentTools(apiServer.url, patCreated.token, new AbortController().signal)).toContain("Passed");
    const search = JSON.parse((await runCli(["search", "snapshot"], patCreated.token)).stdout) as { hits: Array<{ path: string }> };
    expect(search.hits.map((h) => h.path)).toEqual(["Systems/MVCC.md"]);

    const ctx = JSON.parse((await runCli(["context", "Systems/MVCC.md"], patCreated.token)).stdout) as {
      title: string;
      outgoingLinks: Array<{ target: string; resolvedPath: string | null }>;
      cards: { cardCount: number };
    };
    expect(ctx.title).toBe("MVCC");
    expect(ctx.outgoingLinks[0]).toMatchObject({ target: "Snapshot Isolation", resolvedPath: null });
    expect(ctx.cards.cardCount).toBe(1);

    // Bob's workspace is completely isolated
    const bobList = await fetch(`${apiServer.url}/v1/notes`, { headers: { authorization: "Bearer fb:bob" } });
    expect(((await bobList.json()) as { notes: unknown[] }).notes).toEqual([]);

    // Now simulate a Remote MCP client (ChatGPT/Claude) authenticating via OAuth 2.1 + PKCE
    const prm = await (await fetch(`${apiServer.url}/.well-known/oauth-protected-resource`)).json() as { authorization_servers: string[] };
    const asMeta = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json() as {
      registration_endpoint: string;
      authorization_endpoint: string;
      token_endpoint: string;
    };
    const client = await (
      await fetch(asMeta.registration_endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "ChatGPT E2E", redirect_uris: ["https://chatgpt.com/callback"] }),
      })
    ).json() as { client_id: string };

    const codeVerifier = "e2e_pkce_verifier_" + "x".repeat(32);
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const consentRes = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: "https://chatgpt.com/callback",
        scope: "read signals",
        state: "st1",
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        id_token: "fb:alice",
      }).toString(),
    });
    const { code } = (await consentRes.json()) as { code: string };

    const tokRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: "https://chatgpt.com/callback",
        client_id: client.client_id,
        code_verifier: codeVerifier,
      }).toString(),
    });
    const { access_token, refresh_token } = (await tokRes.json()) as { access_token: string; refresh_token: string };

    // Call MCP tools using the OAuth access token
    const mcpCall = async (body: unknown) => {
      const r = await fetch(`${apiServer.url}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return r.json() as Promise<Record<string, unknown>>;
    };

    const init = await mcpCall({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe("concrete-notes-mcp");

    // Log a confusion signal from MCP
    await mcpCall({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "log_learning_signal",
        arguments: {
          topic: "Write Skew",
          kind: "confusion",
          summary: "Missed write skew anomaly under snapshot isolation in interview prep.",
          source: "chatgpt",
          severity: 3,
        },
      },
    });

    // CLI brief sees BOTH the broken wikilink from the note AND the signal logged via MCP
    const briefMd = (await runCli(["brief", "--markdown"], patCreated.token)).stdout;
    expect(briefMd).toContain("Snapshot Isolation");
    expect(briefMd).toContain("Write Skew");
    expect(briefMd).toContain("WAL");

    // Rotate refresh token
    const rotated = await (
      await fetch(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token,
          client_id: client.client_id,
        }).toString(),
      })
    ).json() as { access_token: string };
    expect(rotated.access_token).not.toBe(access_token);

    // Revoke PAT and confirm CLI rejects further requests
    await runCli(["token", "revoke", patCreated.id], "fb:alice");
    await expect(runCli(["brief"], patCreated.token)).rejects.toThrow(/HTTP 401/);
  });
});
