import { AuthError, bearerToken, type TokenVerifier } from "./auth";
import { BurstLimiter } from "./burst";
import { type Config, DEFAULT_APP_URL, hasVaultAccess } from "./config";
import { corsHeaders, preflight } from "./cors";
import { ApiError, mapError } from "./errors";
import { json, textResponse, type Cors } from "./http";
import type { NotesRepo } from "./repo";
import { searchNotes, type SearchHit } from "./search";
import {
  countDue,
  MANIFEST_FILE,
  parseManifest,
  shardCount,
  shardFile,
  summarizeStudy,
} from "./study";
import { buildNoteContext } from "./context";
import { hasScope, parseAgentScopes, type Scope } from "./scopes";
import type { TokenStore } from "./tokens";
import { handleOAuthRoute, type OAuthStore } from "./oauth";
import { appendSignal, deleteSignal, listSignals } from "./signals";
import { findKnowledgeGaps, getLearningBrief, renderBriefMarkdown, type GapCategory } from "./learning";
import { handleMcpRequest, type McpAnalyticsClient } from "./mcp";
import { buildOpenApiSpec } from "./openapi";
import type { NoteMeta } from "../../../src/backend/cloud/CloudRepository";

export const MAX_BODY_BYTES = 1024 * 1024;

const NOOP_RELEASE = () => {};

export interface Deps {
  config: Config;
  /** Verifies any supported Bearer token (Firebase ID token, PAT, or OAuth access token). */
  verifyToken: TokenVerifier;
  /** Strictly verifies Firebase ID tokens (used by OAuth consent so PATs cannot mint OAuth grants). */
  verifyFirebase?: TokenVerifier;
  /** Factory per request; the repo is scoped to the caller's uid. */
  openRepo: (uid: string) => NotesRepo;
  /** Optional PAT store for `/v1/tokens`. */
  tokenStore?: TokenStore;
  /** Optional OAuth store for `/oauth/*`. */
  oauthStore?: OAuthStore;
  supportsConsent?: (url: URL) => Promise<boolean>;
  burst?: BurstLimiter;
  /** Optional PostHog MCP analytics client for `/mcp` tool calls. */
  mcpAnalytics?: McpAnalyticsClient | null;
  now?: () => number;
  log?: (entry: Record<string, unknown>) => void;
}

// ── Routing ──────────────────────────────────────────────────────────────────

interface NoteRoute {
  kind: "list" | "note";
  /** Remainder after `/v1/notes/`, decoded. */
  path: string;
  context: boolean;
}

function parseNoteRoute(pathname: string): NoteRoute | { error: "invalid_path" } {
  if (pathname === "/v1/notes" || pathname === "/v1/notes/") return { kind: "list", path: "", context: false };
  const trimmed = pathname.slice("/v1/notes/".length).replace(/\/+$/, "");
  const isContext = trimmed.endsWith("/context");
  const rawPath = isContext ? trimmed.slice(0, -"/context".length) : trimmed;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { error: "invalid_path" };
  }
  if (!decoded.trim()) return { error: "invalid_path" };
  return { kind: "note", path: decoded, context: isContext };
}

function issuerFor(url: URL, config: Config): string {
  return config.publicUrl ?? url.origin;
}

function unauthorizedResponse(issuer: string, cors: Cors): Response {
  return new Response(JSON.stringify({ error: "unauthorized" }), {
    status: 401,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "www-authenticate": `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"`,
      ...cors,
    },
  });
}

function forbiddenResponse(scope: Scope, cors: Cors): Response {
  return json(403, { error: "forbidden", message: `Scope "${scope}" is required.` }, cors);
}

export async function handleRequest(req: Request, deps: Deps): Promise<Response> {
  const { config } = deps;
  const origin = req.headers.get("origin");
  const cors = corsHeaders(origin, config.allowedOrigins);
  const url = new URL(req.url);
  const issuer = issuerFor(url, config);
  const log = deps.log ?? (() => {});
  const now = deps.now ?? (() => Date.now());

  if (req.method === "OPTIONS") return preflight(req, config.allowedOrigins);

  try {
    if (url.pathname === "/health") {
      if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
      const vault = hasVaultAccess(config);
      if (url.searchParams.get("details") === "true") {
        return json(200, {
          ok: true,
          vault,
          service: "concrete-notes-api",
          version: "0.3.0",
          subsystems: {
            firestore: vault,
            tokens: Boolean(deps.tokenStore),
            oauth: Boolean(deps.oauthStore),
            mcp: vault,
            openapi: true,
          },
        }, cors);
      }
      return json(200, { ok: true, vault }, cors);
    }

    if (url.pathname === "/openapi.json") {
      if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
      return json(200, buildOpenApiSpec(issuer), cors);
    }

    // OAuth discovery & authorization routes (do not carry a Bearer resource token).
    if (url.pathname.startsWith("/.well-known/") || url.pathname.startsWith("/oauth/")) {
      if (!deps.oauthStore) {
        return json(503, { error: "oauth_unavailable", message: "OAuth store is not configured on this worker." }, cors);
      }
      if (!hasVaultAccess(config) && url.pathname.startsWith("/oauth/")) {
        return json(503, { error: "vault_unavailable", message: "FIREBASE_SERVICE_ACCOUNT is not configured on this worker." }, cors);
      }
      const oauthRes = await handleOAuthRoute(req, url, {
        store: deps.oauthStore,
        supportsConsent: deps.supportsConsent,
        verifyFirebase: deps.verifyFirebase ?? deps.verifyToken,
        issuer,
        appUrl: config.appUrl ?? DEFAULT_APP_URL,
        cors,
        now,
      });
      if (oauthRes) return oauthRes;
      return json(404, { error: "not_found" }, cors);
    }

    const isMcp = url.pathname === "/mcp" || url.pathname === "/mcp/";
    if (!isMcp && !url.pathname.startsWith("/v1/")) {
      return json(404, { error: "not_found" }, cors);
    }
    if (!hasVaultAccess(config)) {
      return json(503, { error: "vault_unavailable", message: "FIREBASE_SERVICE_ACCOUNT is not configured on this worker." }, cors);
    }

    const token = bearerToken(req);
    if (!token) return unauthorizedResponse(issuer, cors);
    let uid: string;
    let scopes: readonly Scope[] | undefined;
    try {
      const authed = await deps.verifyToken(token);
      uid = authed.uid;
      scopes = authed.scopes;
    } catch (err) {
      if (err instanceof AuthError) return unauthorizedResponse(issuer, cors);
      throw err;
    }

    const release = deps.burst ? deps.burst.acquire(uid) : NOOP_RELEASE;
    if (!release) return json(429, { error: "rate_limited" }, cors);
    try {
      const repo = deps.openRepo(uid);
      if (isMcp) {
        return await handleMcpRequest(req, { uid, scopes, repo, cors, now, analytics: deps.mcpAnalytics });
      }
      return await routeV1(req, url, { uid, scopes, repo, cors, log, now, tokenStore: deps.tokenStore });
    } finally {
      release();
    }
  } catch (err) {
    deps.log?.({ level: "error", event: "unhandled", error: String(err) });
    const mapped = mapError(err);
    return json(mapped.status, mapped.body, cors);
  }
}

interface Caller {
  uid: string;
  scopes?: readonly Scope[];
  repo: NotesRepo;
  cors: Cors;
  now: () => number;
  tokenStore?: TokenStore;
  log: (entry: Record<string, unknown>) => void;
}

async function routeV1(req: Request, url: URL, caller: Caller): Promise<Response> {
  const { repo, cors } = caller;
  const { pathname } = url;

  // ── Learning brief, gaps, signals ──────────────────────────────────────────
  if (pathname === "/v1/brief" || pathname === "/v1/brief/") {
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
    if (!hasScope(caller.scopes, "read")) return forbiddenResponse("read", cors);
    return briefRoute(url, caller);
  }

  if (pathname === "/v1/gaps" || pathname === "/v1/gaps/") {
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
    if (!hasScope(caller.scopes, "read")) return forbiddenResponse("read", cors);
    return gapsRoute(url, caller);
  }

  if (pathname === "/v1/signals" || pathname === "/v1/signals/") {
    if (req.method === "GET") {
      if (!hasScope(caller.scopes, "read")) return forbiddenResponse("read", cors);
      return listSignalsRoute(url, caller);
    }
    if (req.method === "POST") {
      if (!hasScope(caller.scopes, "signals")) return forbiddenResponse("signals", cors);
      return createSignalRoute(req, caller);
    }
    return json(405, { error: "method_not_allowed" }, cors);
  }

  if (pathname.startsWith("/v1/signals/")) {
    if (req.method !== "DELETE") return json(405, { error: "method_not_allowed" }, cors);
    if (!hasScope(caller.scopes, "signals")) return forbiddenResponse("signals", cors);
    const id = decodeURIComponent(pathname.slice("/v1/signals/".length).replace(/\/+$/, ""));
    if (!id) return json(400, { error: "bad_request", detail: "Missing signal id." }, cors);
    const deleted = await deleteSignal(
      { readData: (k) => repo.readData(k), writeData: (k, t) => repo.writeData(k, t), now: caller.now },
      id,
    );
    if (!deleted) return json(404, { error: "not_found", message: `No signal "${id}".` }, cors);
    return json(200, { ok: true, id }, cors);
  }

  // ── Personal Access Tokens (admin scope / Firebase ID token only) ─────────
  if (pathname === "/v1/tokens" || pathname === "/v1/tokens/") {
    if (!hasScope(caller.scopes, "admin")) return forbiddenResponse("admin", cors);
    if (!caller.tokenStore) {
      return json(503, { error: "tokens_unavailable", message: "Token store is not configured." }, cors);
    }
    if (req.method === "GET") {
      const tokens = await caller.tokenStore.list(caller.uid);
      return json(200, { tokens }, cors);
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const label = typeof body?.label === "string" ? body.label.trim() : "";
      if (!label) {
        return json(400, { error: "bad_request", detail: 'Body must be JSON: { "label": "my-cli", "scopes": ["read","write","signals"] }' }, cors);
      }
      const scopes = parseAgentScopes(body?.scopes);
      if (scopes.length === 0) {
        return json(400, { error: "bad_request", detail: "No valid agent scopes requested (read, write, signals)." }, cors);
      }
      let expiresInDays: number | null = null;
      if (body?.expiresInDays !== undefined && body?.expiresInDays !== null) {
        const n = Number(body.expiresInDays);
        if (!Number.isFinite(n) || n <= 0) {
          return json(400, { error: "bad_request", detail: "expiresInDays must be a positive number or null." }, cors);
        }
        expiresInDays = n;
      }
      const created = await caller.tokenStore.create({
        uid: caller.uid,
        label,
        scopes,
        expiresInDays,
        now: caller.now(),
      });
      return json(201, created, cors);
    }
    return json(405, { error: "method_not_allowed" }, cors);
  }

  if (pathname.startsWith("/v1/tokens/")) {
    if (!hasScope(caller.scopes, "admin")) return forbiddenResponse("admin", cors);
    if (!caller.tokenStore) {
      return json(503, { error: "tokens_unavailable", message: "Token store is not configured." }, cors);
    }
    if (req.method !== "DELETE") return json(405, { error: "method_not_allowed" }, cors);
    const id = decodeURIComponent(pathname.slice("/v1/tokens/".length).replace(/\/+$/, ""));
    if (!id) return json(400, { error: "bad_request", detail: "Missing token id." }, cors);
    const revoked = await caller.tokenStore.revoke(caller.uid, id, caller.now());
    if (!revoked) return json(404, { error: "not_found", message: `No token "${id}".` }, cors);
    return json(200, { ok: true, id }, cors);
  }

  // ── Existing vault & note endpoints ────────────────────────────────────────
  if (pathname === "/v1/vault" || pathname === "/v1/vault/") {
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
    if (!hasScope(caller.scopes, "read")) return forbiddenResponse("read", cors);
    return vaultOverview(url, caller);
  }
  if (pathname === "/v1/search") {
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
    if (!hasScope(caller.scopes, "read")) return forbiddenResponse("read", cors);
    return searchRoute(url, caller);
  }
  if (pathname === "/v1/rename" || pathname === "/v1/rename/") {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" }, cors);
    if (!hasScope(caller.scopes, "write")) return forbiddenResponse("write", cors);
    return renameRoute(req, caller);
  }

  if (pathname === "/v1/notes" || pathname.startsWith("/v1/notes/")) {
    const route = parseNoteRoute(pathname);
    if ("error" in route) return json(400, { error: "bad_request", detail: "Unusable note path." }, cors);
    if (route.kind === "list") {
      if (req.method === "GET") {
        if (!hasScope(caller.scopes, "read")) return forbiddenResponse("read", cors);
        const tree = await repo.listTree();
        return json(200, { notes: tree.notes, folders: tree.folders }, cors);
      }
      if (req.method === "POST") {
        if (!hasScope(caller.scopes, "write")) return forbiddenResponse("write", cors);
        return createNoteRoute(req, caller);
      }
      return json(405, { error: "method_not_allowed" }, cors);
    }
    if (route.context) {
      if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
      if (!hasScope(caller.scopes, "read")) return forbiddenResponse("read", cors);
      const context = await buildNoteContext(
        { readAllNotes: () => repo.readAllNotes(), readData: (key) => repo.readData(key), now: caller.now },
        route.path,
      );
      if (!context) return json(404, { error: "not_found", message: `No note at "${route.path}".` }, cors);
      return json(200, context, cors);
    }
    switch (req.method) {
      case "GET":
        if (!hasScope(caller.scopes, "read")) return forbiddenResponse("read", cors);
        return readNoteRoute(url, route.path, caller);
      case "PUT":
        if (!hasScope(caller.scopes, "write")) return forbiddenResponse("write", cors);
        return writeNoteRoute(req, route.path, caller);
      case "DELETE":
        if (!hasScope(caller.scopes, "write")) return forbiddenResponse("write", cors);
        await repo.remove(route.path);
        return json(200, { ok: true, path: route.path }, cors);
      default:
        return json(405, { error: "method_not_allowed" }, cors);
    }
  }

  return json(404, { error: "not_found" }, cors);
}

// ── Handlers ────────────────────────────────────────────────────────────────

function learningDepsOf(caller: Caller) {
  return {
    listTree: () => caller.repo.listTree(),
    readAllNotes: () => caller.repo.readAllNotes(),
    readData: (key: string) => caller.repo.readData(key),
    writeData: (key: string, text: string) => caller.repo.writeData(key, text),
    now: caller.now,
  };
}

async function briefRoute(url: URL, caller: Caller): Promise<Response> {
  const refresh = url.searchParams.get("refresh") === "true";
  const limit = clampInt(url.searchParams.get("limit"), 5, 1, 25);
  const format = url.searchParams.get("format") === "markdown" ? "markdown" : "json";
  const brief = await getLearningBrief(learningDepsOf(caller), { refresh, limitPerCategory: limit });
  if (format === "markdown") {
    return textResponse(200, renderBriefMarkdown(brief), "text/markdown; charset=utf-8", caller.cors);
  }
  return json(200, brief, caller.cors);
}

async function gapsRoute(url: URL, caller: Caller): Promise<Response> {
  const refresh = url.searchParams.get("refresh") === "true";
  const limit = clampInt(url.searchParams.get("limit"), 20, 1, 100);
  const rawCategory = url.searchParams.get("category");
  const validCategories = ["revisit", "bridge", "verify", "frontier"];
  if (rawCategory && !validCategories.includes(rawCategory)) {
    return json(400, { error: "bad_request", detail: `category must be one of: ${validCategories.join(", ")}` }, caller.cors);
  }
  const result = await findKnowledgeGaps(learningDepsOf(caller), {
    category: rawCategory ? (rawCategory as GapCategory) : null,
    limit,
    refresh,
  });
  return json(200, result, caller.cors);
}

async function listSignalsRoute(url: URL, caller: Caller): Promise<Response> {
  const limit = clampInt(url.searchParams.get("limit"), 50, 1, 200);
  const result = await listSignals(
    { readData: (k) => caller.repo.readData(k) },
    {
      topic: url.searchParams.get("topic") ?? undefined,
      kind: url.searchParams.get("kind") ?? undefined,
      source: url.searchParams.get("source") ?? undefined,
      limit,
    },
  );
  return json(200, result, caller.cors);
}

async function createSignalRoute(req: Request, caller: Caller): Promise<Response> {
  const body = await readJsonBody(req);
  if (!body) {
    return json(400, { error: "bad_request", detail: 'Body must be JSON: { "topic": "...", "kind": "gap", "summary": "..." }' }, caller.cors);
  }
  const res = await appendSignal(
    {
      readData: (k) => caller.repo.readData(k),
      writeData: (k, t) => caller.repo.writeData(k, t),
      now: caller.now,
    },
    {
      topic: body.topic,
      kind: body.kind,
      summary: body.summary,
      source: body.source,
      notePath: body.notePath,
      severity: body.severity,
    },
  );
  if (!res.ok) return json(400, { error: "bad_request", detail: res.detail }, caller.cors);
  return json(201, { signal: res.signal, total: res.total }, caller.cors);
}

async function readNoteRoute(url: URL, path: string, caller: Caller): Promise<Response> {
  const { repo, cors } = caller;
  const body = await repo.readNote(path);
  if (body === null) return json(404, { error: "not_found", message: `No note at "${path}".` }, cors);
  if (url.searchParams.get("raw") === "true") {
    return textResponse(200, body, "text/markdown; charset=utf-8", cors);
  }
  return json(200, { path, body }, cors);
}

async function writeNoteRoute(req: Request, path: string, caller: Caller): Promise<Response> {
  const { repo, cors } = caller;
  const body = await readJsonBody(req);
  if (typeof body?.body !== "string" || !body.body) {
    return json(400, { error: "bad_request", detail: 'Body must be JSON: { "body": "<markdown>" }' }, cors);
  }
  const result = await repo.writeNote(path, body.body);
  return json(200, result, cors);
}

async function createNoteRoute(req: Request, caller: Caller): Promise<Response> {
  const { repo, cors } = caller;
  const body = await readJsonBody(req);
  if (typeof body?.name !== "string" || !body.name.trim()) {
    return json(400, { error: "bad_request", detail: 'Body must be JSON: { "name": "Folder/Note" }' }, cors);
  }
  if (body.body !== undefined && typeof body.body !== "string") {
    return json(400, { error: "bad_request", detail: '"body" must be a string when present' }, cors);
  }
  const path = await repo.createNote(body.name, body.body);
  return json(201, { path }, cors);
}

async function renameRoute(req: Request, caller: Caller): Promise<Response> {
  const { repo, cors } = caller;
  const body = await readJsonBody(req);
  if (typeof body?.from !== "string" || !body.from.trim() || typeof body?.to !== "string" || !body.to.trim()) {
    return json(400, { error: "bad_request", detail: 'Body must be JSON: { "from": "...", "to": "..." }' }, cors);
  }
  const path = await repo.rename(body.from, body.to);
  return json(200, { path }, cors);
}

async function searchRoute(url: URL, caller: Caller): Promise<Response> {
  const { repo, cors } = caller;
  const query = url.searchParams.get("q") ?? "";
  if (!query.trim()) return json(400, { error: "bad_request", detail: "Missing ?q=<query>" }, cors);
  const limit = clampInt(url.searchParams.get("limit"), 20, 1, 50);
  const notes = await repo.readAllNotes();
  const hits: SearchHit[] = searchNotes(
    notes.map((n) => ({ path: n.path, body: n.body })),
    query,
    limit,
  );
  return json(200, { query, hits }, cors);
}

async function vaultOverview(url: URL, caller: Caller): Promise<Response> {
  const { repo, cors } = caller;
  const includeDue = url.searchParams.get("due") === "true";
  const tree = await repo.listTree();
  const manifest = parseManifest(await repo.readData(MANIFEST_FILE));
  const study = summarizeStudy(manifest, caller.now());
  const due = includeDue
    ? await countDue(
        manifest,
        (index) => repo.readData(shardFile(index)),
        caller.now(),
      )
    : null;
  return json(
    200,
    {
      notes: tree.notes.map((n: NoteMeta) => ({ path: n.path, updatedAt: n.updatedAt, size: n.size })),
      folders: tree.folders,
      counts: {
        notes: tree.notes.length,
        folders: tree.folders.length,
      },
      study: { ...study, ...(due !== null ? { dueNow: due } : {}), shards: shardCount(manifest) },
    },
    cors,
  );
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new ApiError(413, "payload_too_large", "Request body is too large.");
  const raw = await req.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    throw new ApiError(413, "payload_too_large", "Request body is too large.");
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}
