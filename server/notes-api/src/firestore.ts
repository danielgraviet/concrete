/**
 * Minimal Firestore REST client for the notes API.
 *
 * The web app talks to Firestore with the client SDK (scoped by security
 * rules); this worker cannot reuse that, so it speaks the same REST surface
 * firebase-admin uses (`https://firestore.googleapis.com/v1/...`) with a
 * service-account access token. Security rules do not apply to it — the
 * worker's own checks (Firebase ID token → uid) are the boundary.
 *
 * Doc layout (mirrors `src/backend/cloud/firebase/FirebaseCloudRepository.ts`):
 *   users/{uid}/notes/{noteId}     { path, body, updatedAt, size }
 *   users/{uid}/folders/{encPath}  { path }
 *   users/{uid}/data/{encKey}      { key, text, updatedAt, parts }   ← head
 *   users/{uid}/data/{encKey}~{n}  { key, text, updatedAt, part: n } ← sealed chunks
 */

import { DEFAULT_FIRESTORE_BASE } from "./config";

export class FirestoreError extends Error {
  /** HTTP status, e.g. 404. */
  readonly status: number;
  /** Google status code, e.g. "NOT_FOUND", "ALREADY_EXISTS". */
  readonly code: string | undefined;
  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = "FirestoreError";
    this.status = status;
    this.code = code;
  }
}

// ── Value mapping (the subset the repo writes: strings, numbers, booleans) ──

/** Plain JSON value → Firestore REST `Value` object. */
export function encodeValue(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => encodeValue(item)) } };
  }
  if (typeof value === "object") {
    return { mapValue: toDocumentFields(value as Record<string, unknown>) };
  }
  throw new FirestoreError(0, undefined, `Unsupported field value type: ${typeof value}`);
}

/** Firestore REST `Value` object → plain JSON value. */
export function decodeValue(value: Record<string, unknown>): unknown {
  if ("stringValue" in value) return value.stringValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("booleanValue" in value) return value.booleanValue;
  if ("nullValue" in value) return null;
  if ("arrayValue" in value) {
    const values = (value.arrayValue as { values?: unknown[] })?.values ?? [];
    return values.map((v) => decodeValue(v as Record<string, unknown>));
  }
  if ("mapValue" in value) {
    return decodeFields(((value.mapValue as { fields?: unknown }).fields ?? {}) as Record<string, Record<string, unknown>>);
  }
  return null;
}

/** `fields` map of a REST document → plain object. */
export function decodeFields(fields: Record<string, Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) out[key] = decodeValue(value);
  return out;
}

/** Plain object → REST document `{ fields: ... }`. */
export function toDocumentFields(values: Record<string, unknown>): { fields: Record<string, Record<string, unknown>> } {
  const fields: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(values)) fields[key] = encodeValue(value);
  return { fields };
}

// ── Query building ──────────────────────────────────────────────────────────

export type QueryOp = "EQUAL" | "GREATER_THAN_OR_EQUAL" | "LESS_THAN";

export interface QueryFilter {
  field: string;
  op: QueryOp;
  value: string;
}

interface RunQueryResponseItem {
  document?: { name?: string; fields?: Record<string, Record<string, unknown>> };
}

// ── Writes ──────────────────────────────────────────────────────────────────

export interface UpdateWrite {
  update: { name: string; fields: Record<string, Record<string, unknown>> };
  /** Restrict the write to these field paths (rename updates use this). */
  updateMask?: { fieldPaths: string[] };
  /** `exists: false` turns the update into an atomic create (409 when present). */
  currentDocument?: { exists: boolean };
}

export interface DeleteWrite {
  delete: string;
}

export type FirestoreWrite = UpdateWrite | DeleteWrite;

// ── Client ──────────────────────────────────────────────────────────────────

export interface FirestoreClientOptions {
  projectId: string;
  /** REST base; defaults to production Firestore (override = emulator). */
  apiBase?: string;
  /** Bearer token source. Omit when targeting the emulator (auth is ignored there). */
  getAccessToken?: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

interface ListResponse {
  documents?: Array<{ name?: string; fields?: Record<string, Record<string, unknown>> }>;
  nextPageToken?: string;
}

/** Largest page Firestore REST allows; listing loops with `nextPageToken`. */
const LIST_PAGE_SIZE = 300;

export class FirestoreClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: FirestoreClientOptions) {
    const api = (opts.apiBase ?? DEFAULT_FIRESTORE_BASE).replace(/\/+$/, "");
    this.base = `${api}/v1/projects/${opts.projectId}/databases/(default)/documents`;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  /** Full resource name prefix for commit writes, e.g. `projects/P/databases/(default)/documents`. */
  private docNamePrefix(): string {
    return `projects/${this.opts.projectId}/databases/(default)/documents`;
  }

  /** URL for a doc/collection path relative to the user root, segments percent-encoded. */
  private url(relPath: string): string {
    return `${this.base}/${relPath.split("/").map(encodeURIComponent).join("/")}`;
  }

  private async request(method: string, url: string, body?: unknown): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.opts.getAccessToken) headers.authorization = `Bearer ${await this.opts.getAccessToken()}`;
    const response = await this.fetchImpl(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await response.text();
    let parsed: Record<string, unknown> | null = null;
    if (raw) {
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        /* fall through to status handling */
      }
    }
    if (!response.ok) {
      const err = (parsed as { error?: { status?: string; message?: string } } | null)?.error;
      throw new FirestoreError(response.status, err?.status, err?.message ?? `Firestore ${method} failed (${response.status})`);
    }
    return parsed ?? {};
  }

  /** Fields of one document, or null when missing. */
  async getDoc(relPath: string): Promise<Record<string, unknown> | null> {
    try {
      const out = await this.request("GET", this.url(relPath));
      const fields = (out.fields ?? {}) as Record<string, Record<string, unknown>>;
      return decodeFields(fields);
    } catch (err) {
      if (err instanceof FirestoreError && err.status === 404) return null;
      throw err;
    }
  }

  /** batchGet returns unordered results. Keep encoded data keys literal in resource names. */
  async getDocs(paths: string[]): Promise<Array<Record<string, unknown> | null>> {
    const names = paths.map(path => `${this.docNamePrefix()}/${path}`);
    const unique = [...new Set(names)];
    const byName = new Map<string, Record<string, unknown> | null>();
    // Limit response size when a shard approaches Firestore's document size limit.
    for (let offset = 0; offset < unique.length; offset += 16) {
      const documents = unique.slice(offset, offset + 16);
      const rows = await this.request("POST", `${this.base}:batchGet`, { documents });
      if (!Array.isArray(rows)) throw new FirestoreError(502, undefined, "Invalid batch response");
      for (const row of rows) {
        if (row.found?.name) byName.set(row.found.name, decodeFields(row.found.fields ?? {}));
        else if (row.missing) byName.set(row.missing, null);
      }
    }
    return names.map(name => {
      if (!byName.has(name)) throw new FirestoreError(502, undefined, "Incomplete batch response");
      return byName.get(name)!;
    });
  }

  /** Every document of a collection, optionally masked to a few field paths. */
  async listDocs(
    relCollection: string,
    opts: { mask?: string[] } = {},
  ): Promise<Array<{ id: string; fields: Record<string, unknown> }>> {
    const out: Array<{ id: string; fields: Record<string, unknown> }> = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ pageSize: String(LIST_PAGE_SIZE) });
      for (const field of opts.mask ?? []) params.append("mask.fieldPaths", field);
      if (pageToken) params.set("pageToken", pageToken);
      const page = (await this.request("GET", `${this.url(relCollection)}?${params}`)) as ListResponse;
      for (const doc of page.documents ?? []) {
        const id = relDocId(doc.name ?? "");
        out.push({ id, fields: decodeFields((doc.fields ?? {}) as Record<string, Record<string, unknown>>) });
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** Documents matching field filters (EQUAL / range ops ANDed together). */
  async runQuery(
    relParent: string,
    collectionId: string,
    filters: QueryFilter[],
    opts: { limit?: number } = {},
  ): Promise<Array<{ id: string; fields: Record<string, unknown> }>> {
    const fieldFilters = filters.map((f) => ({
      fieldFilter: { field: { fieldPath: f.field }, op: f.op, value: { stringValue: f.value } },
    }));
    const where =
      fieldFilters.length === 1
        ? fieldFilters[0]
        : fieldFilters.length > 1
          ? { compositeFilter: { op: "AND", filters: fieldFilters } }
          : undefined;
    const structuredQuery: Record<string, unknown> = { from: [{ collectionId }] };
    if (where) structuredQuery.where = where;
    if (opts.limit !== undefined) structuredQuery.limit = opts.limit;
    const parent = relParent ? this.url(relParent) : this.base;
    const items = (await this.request("POST", `${parent}:runQuery`, {
      structuredQuery,
    })) as unknown as RunQueryResponseItem[];
    const out: Array<{ id: string; fields: Record<string, unknown> }> = [];
    for (const item of Array.isArray(items) ? items : []) {
      if (!item.document?.name) continue;
      out.push({
        id: relDocId(item.document.name),
        fields: decodeFields((item.document.fields ?? {}) as Record<string, Record<string, unknown>>),
      });
    }
    return out;
  }

  /** Upsert (or create with precondition) a document by relative path. */
  async patchDoc(relPath: string, values: Record<string, unknown>): Promise<void> {
    await this.request("PATCH", this.url(relPath), toDocumentFields(values));
  }

  /** Apply a batch of writes atomically (single commit; batch upstream for > 450). */
  async commit(writes: FirestoreWrite[]): Promise<void> {
    await this.request("POST", `${this.base}:commit`, { writes });
  }

  /** Delete one document by relative path. 404 surfaces as FirestoreError. */
  async deleteDoc(relPath: string): Promise<void> {
    await this.request("DELETE", this.url(relPath));
  }

  // ── helpers for building commit writes ──────────────────────────────────

  /** Full resource name (`projects/…`) for a doc under the user root. */
  docName(relPath: string): string {
    return `${this.docNamePrefix()}/${relPath}`;
  }

  updateWrite(relPath: string, values: Record<string, unknown>, extra: { mask?: string[]; ifNotExists?: boolean } = {}): UpdateWrite {
    const write: UpdateWrite = { update: { name: this.docName(relPath), fields: toDocumentFields(values).fields } };
    if (extra.mask) write.updateMask = { fieldPaths: extra.mask };
    if (extra.ifNotExists) write.currentDocument = { exists: false };
    return write;
  }

  deleteWrite(relPath: string): DeleteWrite {
    return { delete: this.docName(relPath) };
  }
}

/** Doc id from a full REST document name (`…/documents/users/u/notes/ID` → `ID`). */
export function relDocId(name: string): string {
  const index = name.lastIndexOf("/");
  return index >= 0 ? name.slice(index + 1) : name;
}
