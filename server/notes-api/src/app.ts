import { AuthError, bearerToken, type TokenVerifier } from "./auth";
import { BurstLimiter } from "./burst";
import { type Config, hasVaultAccess } from "./config";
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
import type { NoteMeta } from "../../../src/backend/cloud/CloudRepository";

export const MAX_BODY_BYTES = 1024 * 1024;

const NOOP_RELEASE = () => {};

export interface Deps {
  config: Config;
  verifyToken: TokenVerifier;
  /** Factory per request; the repo is scoped to the caller's uid. */
  openRepo: (uid: string) => NotesRepo;
  burst?: BurstLimiter;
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

export async function handleRequest(req: Request, deps: Deps): Promise<Response> {
  const { config } = deps;
  const origin = req.headers.get("origin");
  const cors = corsHeaders(origin, config.allowedOrigins);
  const url = new URL(req.url);
  const log = deps.log ?? (() => {});

  if (req.method === "OPTIONS") return preflight(req, config.allowedOrigins);

  try {
    if (url.pathname === "/health") {
      return req.method === "GET"
        ? json(200, { ok: true, vault: hasVaultAccess(config) }, cors)
        : json(405, { error: "method_not_allowed" }, cors);
    }
    if (!url.pathname.startsWith("/v1/")) {
      return json(404, { error: "not_found" }, cors);
    }
    if (!hasVaultAccess(config)) {
      return json(503, { error: "vault_unavailable", message: "FIREBASE_SERVICE_ACCOUNT is not configured on this worker." }, cors);
    }

    const token = bearerToken(req);
    if (!token) return json(401, { error: "unauthorized" }, cors);
    let uid: string;
    try {
      ({ uid } = await deps.verifyToken(token));
    } catch (err) {
      if (err instanceof AuthError) return json(401, { error: "unauthorized" }, cors);
      throw err;
    }

    const release = deps.burst ? deps.burst.acquire(uid) : NOOP_RELEASE;
    if (!release) return json(429, { error: "rate_limited" }, cors);
    try {
      return await routeV1(req, url, { uid, repo: deps.openRepo(uid), cors, log });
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
  repo: NotesRepo;
  cors: Cors;
  log: (entry: Record<string, unknown>) => void;
}

async function routeV1(req: Request, url: URL, caller: Caller): Promise<Response> {
  const { repo, cors } = caller;
  const { pathname } = url;

  if (pathname === "/v1/vault" || pathname === "/v1/vault/") {
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
    return vaultOverview(url, caller);
  }
  if (pathname === "/v1/search") {
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
    return searchRoute(url, caller);
  }
  if (pathname === "/v1/rename" || pathname === "/v1/rename/") {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" }, cors);
    return renameRoute(req, caller);
  }

  if (pathname === "/v1/notes" || pathname.startsWith("/v1/notes/")) {
    const route = parseNoteRoute(pathname);
    if ("error" in route) return json(400, { error: "bad_request", detail: "Unusable note path." }, cors);
    if (route.kind === "list") {
      if (req.method === "GET") {
        const tree = await repo.listTree();
        return json(200, { notes: tree.notes, folders: tree.folders }, cors);
      }
      if (req.method === "POST") return createNoteRoute(req, caller);
      return json(405, { error: "method_not_allowed" }, cors);
    }
    if (route.context) {
      if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
      const context = await buildNoteContext(
        { readAllNotes: () => repo.readAllNotes(), readData: (key) => repo.readData(key), now: () => Date.now() },
        route.path,
      );
      if (!context) return json(404, { error: "not_found", message: `No note at "${route.path}".` }, cors);
      return json(200, context, cors);
    }
    switch (req.method) {
      case "GET":
        return readNoteRoute(url, route.path, caller);
      case "PUT":
        return writeNoteRoute(req, route.path, caller);
      case "DELETE":
        await repo.remove(route.path);
        return json(200, { ok: true, path: route.path }, cors);
      default:
        return json(405, { error: "method_not_allowed" }, cors);
    }
  }

  return json(404, { error: "not_found" }, cors);
}

// ── Handlers ────────────────────────────────────────────────────────────────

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
  const study = summarizeStudy(manifest, Date.now());
  const due = includeDue
    ? await countDue(
        manifest,
        (index) => repo.readData(shardFile(index)),
        Date.now(),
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
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}
