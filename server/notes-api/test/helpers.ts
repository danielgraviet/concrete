import type { Config } from "../src/config";
import { DEFAULT_FIRESTORE_BASE } from "../src/config";
import type { Deps } from "../src/app";
import { AuthError, type TokenVerifier } from "../src/auth";
import {
  decodeFields,
  encodeValue,
  FirestoreClient,
  relDocId,
  type FirestoreWrite,
} from "../src/firestore";
import { NotesRepo } from "../src/repo";
import {
  ancestorFolders,
  byteLength,
  ensureMdExtension,
  isUnder,
  normalizePath,
  noteTitle,
  reprefix,
} from "../../../src/backend/cloud/paths";
import {
  ConflictError,
  InvalidPathError,
  NotFoundError,
  PayloadTooLargeError,
} from "../../../src/backend/cloud/errors";
import { MAX_PAYLOAD_BYTES } from "../../../src/backend/cloud/CloudRepository";

// ── Shared test config ───────────────────────────────────────────────────────

export const TEST_PROJECT = "concrete-test";
export const FAKE_API_BASE = "https://firestore.example.com";
const BASE = `${FAKE_API_BASE}/v1/projects/${TEST_PROJECT}/databases/(default)/documents`;
const DOC_PREFIX = `projects/${TEST_PROJECT}/databases/(default)/documents`;

export function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    firebaseProjectId: TEST_PROJECT,
    allowedOrigins: ["https://app.example.com", "http://localhost:5173"],
    serviceAccount: { client_email: "sa@test.iam.gserviceaccount.com", private_key: "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----" },
    firestoreApiBase: DEFAULT_FIRESTORE_BASE,
    ...overrides,
  };
}

/** Accepts tokens of the form `good:<uid>`. */
export const fakeVerifier: TokenVerifier = async (token) => {
  if (token.startsWith("good:")) return { uid: token.slice(5) };
  throw new AuthError("bad token");
};

// ── In-memory Firestore REST fake ────────────────────────────────────────────

export interface RecordedCall {
  method: string;
  url: string;
  body?: Record<string, unknown>;
}

interface FakeDoc {
  fields: Record<string, unknown>;
}

export function makeFakeFirestore() {
  /** Full rel path (`users/u1/notes/ID`) → doc. */
  const docs = new Map<string, FakeDoc>();
  const calls: RecordedCall[] = [];

  const relFromUrl = (url: string) =>
    url
      .slice(BASE.length + 1)
      .split("?")[0]
      .split("/")
      .map(decodeURIComponent)
      .join("/");
  const collectionDocs = (collection: string) =>
    [...docs.keys()]
      .filter((key) => key.startsWith(`${collection}/`))
      .sort((a, b) => relDocId(a).localeCompare(relDocId(b)));

  const ok = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const err = (status: number, code: string, message: string) =>
    new Response(JSON.stringify({ error: { code: status, status: code, message } }), { status, headers: { "content-type": "application/json" } });

  const encodeDoc = (relPath: string, doc: FakeDoc, mask?: string[]) => {
    const fields: Record<string, Record<string, unknown>> = {};
    for (const [key, value] of Object.entries(doc.fields)) {
      if (mask && !mask.includes(key)) continue;
      fields[key] = encodeValue(value);
    }
    return { name: `${DOC_PREFIX}/${relPath}`, fields };
  };

  function matchQuery(parentRel: string, body: Record<string, unknown>): Array<{ name: string; fields: Record<string, Record<string, unknown>> }> {
    const structured = (body.structuredQuery ?? {}) as {
      from?: Array<{ collectionId?: string }>;
      where?: Record<string, unknown>;
      limit?: number;
    };
    const collectionId = structured.from?.[0]?.collectionId ?? "";
    const collection = parentRel ? `${parentRel}/${collectionId}` : collectionId;
    const filters = unwrapFilters(structured.where);
    const limit = structured.limit;
    const out: Array<{ name: string; fields: Record<string, Record<string, unknown>> }> = [];
    for (const key of collectionDocs(collection)) {
      const doc = docs.get(key)!;
      const matches = filters.every((f) => {
        const value = String(doc.fields[f.field] ?? "");
        if (f.op === "EQUAL") return value === f.value;
        if (f.op === "GREATER_THAN_OR_EQUAL") return value >= f.value;
        if (f.op === "LESS_THAN") return value < f.value;
        return false;
      });
      if (matches) {
        out.push(encodeDoc(key, doc));
        if (limit !== undefined && out.length >= limit) break;
      }
    }
    return out;
  }

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({
      method,
      url,
      ...(init?.body !== undefined && init.body !== null
        ? { body: JSON.parse(String(init.body)) as Record<string, unknown> }
        : {}),
    });

    if (url === `${BASE}:commit`) {
      const writes = ((init?.body ? JSON.parse(String(init.body)) : {}) as { writes?: FirestoreWrite[] }).writes ?? [];
      // Precondition pass: a failed exists:false aborts the whole commit.
      for (const write of writes) {
        if ("update" in write && write.currentDocument?.exists === false) {
          const rel = write.update.name.slice(DOC_PREFIX.length + 1);
          if (docs.has(rel)) return err(409, "ALREADY_EXISTS", "Document already exists");
        }
      }
      for (const write of writes) {
        if ("delete" in write) {
          docs.delete(write.delete.slice(DOC_PREFIX.length + 1));
          continue;
        }
        const rel = write.update.name.slice(DOC_PREFIX.length + 1);
        const incoming = decodeFields(write.update.fields as Record<string, Record<string, unknown>>);
        const mask = write.updateMask?.fieldPaths;
        const existing = docs.get(rel);
        docs.set(rel, { fields: mask && existing ? { ...existing.fields, ...pick(incoming, mask) } : incoming });
      }
      return ok({ writeResults: writes.map(() => ({ updateTime: "now" })) });
    }

    if (url === `${BASE}:batchGet`) {
      const { documents } = JSON.parse(String(init?.body)) as { documents: string[] };
      return ok(documents.reverse().map(name => {
        const path = name.slice(DOC_PREFIX.length + 1);
        const doc = docs.get(path);
        return doc ? { found: { ...encodeDoc(path, doc), name } } : { missing: name };
      }));
    }

    if (url.endsWith(":runQuery")) {
      const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown>;
      const parentRel = relFromUrl(url.slice(0, -":runQuery".length));
      return ok(matchQuery(parentRel, body).map((document) => ({ document })));
    }

    const rel = relFromUrl(url);
    const params = new URLSearchParams(url.split("?")[1] ?? "");
    // The client lists collections with query params (?pageSize=…) and gets
    // docs with bare URLs, which is the only signal a REST fake has.
    const isCollection = method === "GET" && url.includes("?");

    if (method === "GET" && isCollection) {
      const keys = collectionDocs(rel);
      const pageSize = Number(params.get("pageSize") ?? 20);
      const pageToken = params.get("pageToken");
      // A page token names the first document of the next page.
      const start = pageToken ? keys.findIndex((k) => relDocId(k) === pageToken) : 0;
      const page = keys.slice(start, start + pageSize);
      const mask = params.getAll("mask.fieldPaths");
      const next = keys[start + page.length];
      return ok({
        documents: page.map((key) => encodeDoc(key, docs.get(key)!, mask.length ? mask : undefined)),
        ...(next ? { nextPageToken: relDocId(next) } : {}),
      });
    }
    if (method === "GET") {
      const doc = docs.get(rel);
      if (!doc) return err(404, "NOT_FOUND", "Document not found");
      const mask = params.getAll("mask.fieldPaths");
      return ok(encodeDoc(rel, doc, mask.length ? mask : undefined));
    }
    if (method === "PATCH") {
      const body = (init?.body ? JSON.parse(String(init.body)) : {}) as { fields?: Record<string, Record<string, unknown>> };
      const incoming = decodeFields(body.fields ?? {});
      const existing = docs.get(rel);
      const mask = params.getAll("updateMask.fieldPaths");
      const fields =
        mask.length > 0 && existing ? { ...existing.fields, ...pick(incoming, mask) } : incoming;
      docs.set(rel, { fields });
      return ok(encodeDoc(rel, docs.get(rel)!));
    }
    if (method === "DELETE") {
      if (!docs.has(rel)) return err(404, "NOT_FOUND", "Document not found");
      docs.delete(rel);
      return ok({});
    }
    return err(404, "NOT_FOUND", `Unmatched fake route: ${method} ${rel}`);
  }) as typeof fetch;

  return { fetch: fetchImpl, docs, calls };
}

interface SimpleFilter {
  field: string;
  op: string;
  value: string;
}

function unwrapFilters(where: Record<string, unknown> | undefined): SimpleFilter[] {
  if (!where) return [];
  if ("fieldFilter" in where) {
    const ff = where.fieldFilter as { field?: { fieldPath?: string }; op?: string; value?: { stringValue?: string } };
    return [{ field: ff.field?.fieldPath ?? "", op: ff.op ?? "EQUAL", value: ff.value?.stringValue ?? "" }];
  }
  if ("compositeFilter" in where) {
    const cf = where.compositeFilter as { filters?: Array<Record<string, unknown>> };
    return (cf.filters ?? []).flatMap((f) => unwrapFilters(f));
  }
  return [];
}

function pick(values: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (key in values) out[key] = values[key];
  return out;
}

/** A real NotesRepo backed by the fake Firestore. */
export function makeRepo(uid = "u1") {
  const fake = makeFakeFirestore();
  const client = new FirestoreClient({ projectId: TEST_PROJECT, apiBase: FAKE_API_BASE, fetchImpl: fake.fetch });
  const repo = new NotesRepo(client, uid);
  return { fake, client, repo };
}

// ── In-memory NotesRepo fake (for route tests) ───────────────────────────────

interface FakeNote {
  id: string;
  path: string;
  body: string;
  updatedAt: string;
}

export class FakeVaultRepo {
  private nextId = 1;
  readonly noteList: FakeNote[] = [];
  readonly folderSet = new Set<string>();
  /** key → { head, sealed parts in order } */
  readonly dataFiles = new Map<string, { head: string; parts: string[] }>();

  private note(path: string): FakeNote | undefined {
    return this.noteList.find((n) => n.path === path);
  }

  async listTree() {
    const notes = [...this.noteList]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((n) => ({ id: n.id, path: n.path, updatedAt: n.updatedAt, size: byteLength(n.body) }));
    const folders = new Set(this.folderSet);
    for (const n of this.noteList) for (const f of ancestorFolders(n.path)) folders.add(f);
    return { notes, folders: [...folders].sort() };
  }

  async readAllNotes() {
    return [...this.noteList]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((n) => ({ id: n.id, path: n.path, body: n.body, updatedAt: n.updatedAt, size: byteLength(n.body) }));
  }

  async readNote(rawPath: string): Promise<string | null> {
    const path = normalizePath(rawPath);
    const found = this.note(path) ?? (/\.md$/i.test(path) ? undefined : this.note(ensureMdExtension(path)));
    return found ? found.body : null;
  }

  async writeNote(rawPath: string, body: string) {
    const requested = normalizePath(rawPath);
    let existing = this.note(requested);
    if (!existing && !/\.md$/i.test(requested)) existing = this.note(ensureMdExtension(requested));
    const path = existing ? existing.path : ensureMdExtension(requested);
    if (byteLength(body) > MAX_PAYLOAD_BYTES) throw new PayloadTooLargeError(path, byteLength(body), MAX_PAYLOAD_BYTES);
    if (existing) {
      existing.body = body;
      existing.updatedAt = new Date().toISOString();
    } else {
      this.noteList.push({ id: `n${this.nextId++}`, path, body, updatedAt: new Date().toISOString() });
      for (const f of ancestorFolders(path)) this.folderSet.add(f);
    }
    return { path, updatedAt: new Date().toISOString(), size: byteLength(body) };
  }

  async createNote(rawName: string, body?: string) {
    const path = ensureMdExtension(normalizePath(rawName));
    if (this.note(path)) throw new ConflictError(`A note already exists at "${path}"`);
    const text = body ?? `# ${noteTitle(path)}\n\n`;
    if (byteLength(text) > MAX_PAYLOAD_BYTES) throw new PayloadTooLargeError(path, byteLength(text), MAX_PAYLOAD_BYTES);
    this.noteList.push({ id: `n${this.nextId++}`, path, body: text, updatedAt: new Date().toISOString() });
    for (const f of ancestorFolders(path)) this.folderSet.add(f);
    return path;
  }

  async remove(rawPath: string) {
    const path = normalizePath(rawPath);
    const note = this.note(path);
    if (note) {
      this.noteList.splice(this.noteList.indexOf(note), 1);
      return;
    }
    const notesUnder = this.noteList.filter((n) => isUnder(n.path, path));
    const foldersUnder = [...this.folderSet].filter((f) => isUnder(f, path));
    if (notesUnder.length === 0 && foldersUnder.length === 0 && !this.folderSet.has(path)) {
      throw new NotFoundError(`Nothing exists at "${path}"`);
    }
    for (const n of notesUnder) this.noteList.splice(this.noteList.indexOf(n), 1);
    for (const f of [...foldersUnder, path]) this.folderSet.delete(f);
  }

  async rename(fromRaw: string, toRaw: string) {
    const src = normalizePath(fromRaw);
    const note = this.note(src);
    if (note) {
      const dest = ensureMdExtension(normalizePath(toRaw));
      if (dest !== src) {
        if (this.note(dest) || this.folderSet.has(dest)) throw new ConflictError(`"${dest}" already exists`);
        note.path = dest;
        note.updatedAt = new Date().toISOString();
        for (const f of ancestorFolders(dest)) this.folderSet.add(f);
      }
      return dest;
    }
    const dest = normalizePath(toRaw);
    const notesUnder = this.noteList.filter((n) => isUnder(n.path, src));
    const foldersUnder = [...this.folderSet].filter((f) => isUnder(f, src));
    if (notesUnder.length === 0 && foldersUnder.length === 0 && !this.folderSet.has(src)) {
      throw new NotFoundError(`Nothing exists at "${src}"`);
    }
    if (isUnder(dest, src)) throw new InvalidPathError(`Cannot move "${src}" into itself`);
    if (this.note(dest) || this.folderSet.has(dest)) throw new ConflictError(`"${dest}" already exists`);
    for (const n of notesUnder) n.path = reprefix(n.path, src, dest);
    for (const f of foldersUnder) {
      this.folderSet.delete(f);
      this.folderSet.add(reprefix(f, src, dest));
    }
    if (this.folderSet.has(src)) {
      this.folderSet.delete(src);
      this.folderSet.add(dest);
    }
    return dest;
  }

  async readData(key: string): Promise<string | null> {
    const file = this.dataFiles.get(key);
    return file ? file.parts.join("") + file.head : null;
  }

  async writeData(key: string, text: string): Promise<void> {
    if (byteLength(text) > MAX_PAYLOAD_BYTES) throw new PayloadTooLargeError(key, byteLength(text), MAX_PAYLOAD_BYTES);
    this.dataFiles.set(key, { head: text, parts: [] });
  }

  async deleteData(key: string): Promise<void> {
    this.dataFiles.delete(key);
  }
}

// ── Route-test harness ───────────────────────────────────────────────────────

export function makeRouteDeps(opts: { repo?: FakeVaultRepo; config?: Partial<Config> } = {}) {
  const repo = opts.repo ?? new FakeVaultRepo();
  const logs: Record<string, unknown>[] = [];
  const deps: Deps = {
    config: makeConfig(opts.config),
    verifyToken: fakeVerifier,
    openRepo: () => repo as unknown as NotesRepo,
    log: (entry) => logs.push(entry),
  };
  return { deps, repo, logs };
}

export function apiRequest(
  method: string,
  path: string,
  opts: { body?: unknown; token?: string | null; origin?: string } = {},
): Request {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const token = opts.token === undefined ? "good:alice" : opts.token;
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.origin) headers.origin = opts.origin;
  const url = `https://notes-api.example.com${path}`;
  const body = opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
  if (body !== undefined) headers["content-length"] = String(new TextEncoder().encode(body).byteLength);
  return new Request(url, { method, headers, body });
}

export { BASE as FAKE_DOCS_BASE };
