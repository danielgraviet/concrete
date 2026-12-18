/**
 * Note/vault operations for one signed-in user, over the Firestore REST client.
 * Mirrors `src/backend/cloud/firebase/FirebaseCloudRepository.ts` semantics
 * (same paths, errors, limits) by importing the app's own path rules, so the
 * API and the web app can never disagree about what a path means.
 *
 * Every method is scoped to `users/{uid}`; the uid comes from the verified
 * Firebase ID token in `app.ts` and is never a request parameter.
 */

import {
  MAX_PAYLOAD_BYTES,
  type CloudTree,
  type NoteMeta,
} from "../../../src/backend/cloud/CloudRepository";
import {
  ConflictError,
  InvalidPathError,
  NotFoundError,
  PermissionError,
  PayloadTooLargeError,
} from "../../../src/backend/cloud/errors";
import {
  ancestorFolders,
  byteLength,
  encodeDataKey,
  ensureMdExtension,
  isUnder,
  normalizePath,
  noteTitle,
  reprefix,
} from "../../../src/backend/cloud/paths";
import { FirestoreClient, type FirestoreWrite } from "./firestore";

/** Firestore allows 500 writes per commit; stay well under (matches the app). */
const BATCH_LIMIT = 450;
const NOTE_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export interface NoteRecord {
  id: string;
  path: string;
  body: string;
  updatedAt: string;
  size: number;
}

export class NotesRepo {
  constructor(private readonly client: FirestoreClient, private readonly uid: string) {
    if (!uid || uid.includes("/")) throw new PermissionError("No workspace (not signed in)");
  }

  // ── Notes & folders ───────────────────────────────────────────────────────

  /** Note metadata (no bodies) plus every folder, both sorted. */
  async listTree(): Promise<CloudTree> {
    const [notes, folders] = await Promise.all([
      this.client.listDocs(this.notes(), { mask: ["path", "updatedAt", "size"] }),
      this.client.listDocs(this.folders(), { mask: ["path"] }),
    ]);
    const meta: NoteMeta[] = notes.map((doc) => ({
      id: doc.id,
      path: String(doc.fields.path ?? ""),
      updatedAt: String(doc.fields.updatedAt ?? ""),
      size: numberOr(doc.fields.size, byteLength(String(doc.fields.body ?? ""))),
    }));
    meta.sort((a, b) => a.path.localeCompare(b.path));
    const set = new Set(folders.map((doc) => String(doc.fields.path ?? "")).filter(Boolean));
    for (const note of meta) for (const folder of ancestorFolders(note.path)) set.add(folder);
    return { notes: meta, folders: [...set].sort() };
  }

  /** Every note with its body, sorted by path. One collection listing. */
  async readAllNotes(): Promise<NoteRecord[]> {
    const docs = await this.client.listDocs(this.notes());
    const out: NoteRecord[] = docs.map((doc) => ({
      id: doc.id,
      path: String(doc.fields.path ?? ""),
      body: String(doc.fields.body ?? ""),
      updatedAt: String(doc.fields.updatedAt ?? ""),
      size: numberOr(doc.fields.size, 0),
    }));
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  /** Body of the note at `rawPath`, or null. Falls back to `+.md` when the
   *  caller omitted the extension (agents often type a note name, not a path). */
  async readNote(rawPath: string): Promise<string | null> {
    const path = normalizePath(rawPath);
    const found = await this.findNote(path);
    if (found) return found.body;
    if (/\.md$/i.test(path)) return null;
    const withMd = await this.findNote(ensureMdExtension(path));
    return withMd ? withMd.body : null;
  }

  /** Upsert a note body; creates parents (returns the canonical path).
   *
   *  Writing `Stats/Bayes` updates `Stats/Bayes.md` (the path the app uses)
   *  unless an extensionless note already exists at exactly that path.
   */
  async writeNote(rawPath: string, body: string): Promise<{ path: string; updatedAt: string; size: number }> {
    const requested = normalizePath(rawPath);
    let existing = await this.findNote(requested);
    if (!existing && !/\.md$/i.test(requested)) {
      existing = await this.findNote(ensureMdExtension(requested));
    }
    const path = existing ? existing.path : ensureMdExtension(normalizePath(rawPath));
    this.checkSize(path, body);
    const values = { path, body, size: byteLength(body), updatedAt: nowIso() };
    if (existing) {
      await this.client.patchDoc(`${this.notes()}/${existing.id}`, values);
      return { path, updatedAt: values.updatedAt, size: values.size };
    }
    await this.commit([
      ...this.folderOps(ancestorFolders(path)),
      this.client.updateWrite(`${this.notes()}/${newNoteId()}`, values),
    ]);
    return { path, updatedAt: values.updatedAt, size: values.size };
  }

  /** Create a note like the app does (default `# Title` body; conflict when it exists). */
  async createNote(rawName: string, body?: string): Promise<string> {
    const path = ensureMdExtension(normalizePath(rawName));
    const text = body ?? `# ${noteTitle(path)}\n\n`;
    this.checkSize(path, text);
    // Same check-then-create as the app's repo: not atomic against a concurrent
    // create with a different doc id, which Firestore cannot prevent anyway.
    if (await this.findNote(path)) throw new ConflictError(`A note already exists at "${path}"`);
    const fields = { path, body: text, size: byteLength(text), updatedAt: nowIso() };
    await this.commit([
      ...this.folderOps(ancestorFolders(path)),
      this.client.updateWrite(`${this.notes()}/${newNoteId()}`, fields),
    ]);
    return path;
  }

  /** Delete a note, or a folder and everything under it. NotFoundError otherwise. */
  async remove(rawPath: string): Promise<void> {
    const path = normalizePath(rawPath);
    const note = await this.findNote(path);
    if (note) {
      await this.client.deleteDoc(`${this.notes()}/${note.id}`);
      return;
    }
    const [notesUnder, foldersUnder, folderDoc] = await Promise.all([
      this.underPrefix(this.notes(), path),
      this.underPrefix(this.folders(), path),
      this.client.getDoc(`${this.folders()}/${encodeDataKey(path)}`),
    ]);
    if (notesUnder.length === 0 && foldersUnder.length === 0 && folderDoc === null) {
      throw new NotFoundError(`Nothing exists at "${path}"`);
    }
    const ops: FirestoreWrite[] = notesUnder.map((doc) => this.client.deleteWrite(`${this.notes()}/${doc.id}`));
    for (const doc of foldersUnder) ops.push(this.client.deleteWrite(`${this.folders()}/${doc.id}`));
    if (folderDoc !== null) ops.push(this.client.deleteWrite(`${this.folders()}/${encodeDataKey(path)}`));
    await this.commit(ops);
  }

  /** Rename/move a note or folder. Mirrors the app's rename semantics. */
  async rename(fromRaw: string, toRaw: string): Promise<string> {
    const src = normalizePath(fromRaw);
    const note = await this.findNote(src);
    if (note) {
      const dest = ensureMdExtension(normalizePath(toRaw));
      if (dest === src) return src;
      await this.assertFree(dest);
      const stamp = nowIso();
      await this.commit([
        ...this.folderOps(ancestorFolders(dest)),
        this.client.updateWrite(`${this.notes()}/${note.id}`, { path: dest, updatedAt: stamp }, { mask: ["path", "updatedAt"] }),
      ]);
      return dest;
    }

    const dest = normalizePath(toRaw);
    const [notesUnder, foldersUnder, srcFolder] = await Promise.all([
      this.underPrefix(this.notes(), src),
      this.underPrefix(this.folders(), src),
      this.client.getDoc(`${this.folders()}/${encodeDataKey(src)}`),
    ]);
    if (notesUnder.length === 0 && foldersUnder.length === 0 && srcFolder === null) {
      throw new NotFoundError(`Nothing exists at "${src}"`);
    }
    if (dest === src) return src;
    if (isUnder(dest, src)) throw new InvalidPathError(`Cannot move "${src}" into itself`);
    await this.assertFree(dest);

    const stamp = nowIso();
    const ops: FirestoreWrite[] = [...this.folderOps([...ancestorFolders(dest), dest])];
    for (const doc of notesUnder) {
      const oldPath = String(doc.fields.path ?? "");
      ops.push(
        this.client.updateWrite(
          `${this.notes()}/${doc.id}`,
          { path: reprefix(oldPath, src, dest), updatedAt: stamp },
          { mask: ["path", "updatedAt"] },
        ),
      );
    }
    for (const doc of [...foldersUnder, ...(srcFolder !== null ? [{ id: encodeDataKey(src), fields: { path: src } }] : [])]) {
      const oldPath = String(doc.fields.path ?? src);
      const next = reprefix(oldPath, src, dest);
      ops.push(this.client.deleteWrite(`${this.folders()}/${doc.id}`));
      ops.push(this.client.updateWrite(`${this.folders()}/${encodeDataKey(next)}`, { path: next }));
    }
    await this.commit(ops);
    return dest;
  }

  // ── App data (`.vault/*` files) ───────────────────────────────────────────

  // A repository belongs to one request and UID. Coalesce parallel reads from
  // learning, context and due-count callers without caching across writes.
  private pending: Array<{
    path: string;
    resolve: (doc: Record<string, unknown> | null) => void;
    reject: (error: unknown) => void;
  }> = [];

  private readDataDoc(id: string): Promise<Record<string, unknown> | null> {
    return new Promise((resolve, reject) => {
      this.pending.push({ path: `${this.data()}/${id}`, resolve, reject });
      if (this.pending.length === 1) queueMicrotask(() => void this.flushReads());
    });
  }

  private async flushReads(): Promise<void> {
    const batch = this.pending;
    this.pending = [];
    try {
      const docs = batch.length === 1
        ? [await this.client.getDoc(batch[0].path)]
        : await this.client.getDocs(batch.map(item => item.path));
      batch.forEach((item, index) => item.resolve(docs[index]));
    } catch (error) {
      batch.forEach(item => item.reject(error));
    }
  }

  /** Stored text for `key` (reassembling sealed append chunks), or null. */
  async readData(key: string): Promise<string | null> {
    const headId = encodeDataKey(key);
    const head = await this.readDataDoc(headId);
    if (head === null) return null;
    const parts = numberOr(head.parts, 0);
    if (!parts) return String(head.text ?? "");
    const sealed = await Promise.all(
      Array.from({ length: parts }, (_, i) => this.readDataDoc(`${headId}~${i}`)),
    );
    return sealed.map((doc) => String(doc?.text ?? "")).join("") + String(head.text ?? "");
  }

  /** Write a single-document app-data entry under `users/{uid}/data/`. */
  async writeData(key: string, text: string): Promise<void> {
    if (!key) throw new InvalidPathError("Data key is empty");
    this.checkSize(key, text);
    const headId = encodeDataKey(key);
    await this.client.patchDoc(`${this.data()}/${headId}`, {
      key,
      text,
      updatedAt: nowIso(),
      parts: 0,
    });
  }

  /** Delete an app-data entry if present (ignores 404). */
  async deleteData(key: string): Promise<void> {
    if (!key) throw new InvalidPathError("Data key is empty");
    const headId = encodeDataKey(key);
    try {
      await this.client.deleteDoc(`${this.data()}/${headId}`);
    } catch (err) {
      if (err && typeof err === "object" && "status" in err && (err as { status: number }).status === 404) return;
      throw err;
    }
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private notes(): string {
    return `users/${this.uid}/notes`;
  }

  private folders(): string {
    return `users/${this.uid}/folders`;
  }

  private data(): string {
    return `users/${this.uid}/data`;
  }

  private async findNote(path: string): Promise<(NoteRecord & { path: string }) | null> {
    const docs = await this.client.runQuery(`users/${this.uid}`, "notes", [
      { field: "path", op: "EQUAL", value: path },
    ], { limit: 1 });
    const doc = docs[0];
    if (!doc) return null;
    return {
      id: doc.id,
      path: String(doc.fields.path ?? ""),
      body: String(doc.fields.body ?? ""),
      updatedAt: String(doc.fields.updatedAt ?? ""),
      size: numberOr(doc.fields.size, 0),
    };
  }

  /** Docs whose `path` field is strictly under `folder/` (same range as the app). */
  private async underPrefix(collection: string, folder: string): Promise<Array<{ id: string; fields: Record<string, unknown> }>> {
    return this.client.runQuery(`users/${this.uid}`, collection.split("/").pop() as string, [
      { field: "path", op: "GREATER_THAN_OR_EQUAL", value: `${folder}/` },
      { field: "path", op: "LESS_THAN", value: `${folder}0` },
    ]);
  }

  private folderOps(folders: string[]): FirestoreWrite[] {
    return folders.map((folder) =>
      this.client.updateWrite(`${this.folders()}/${encodeDataKey(folder)}`, { path: folder }),
    );
  }

  /** ConflictError when a note or folder already occupies `path`. */
  private async assertFree(path: string): Promise<void> {
    const [noteAt, folderDoc, under] = await Promise.all([
      this.client.runQuery(`users/${this.uid}`, "notes", [{ field: "path", op: "EQUAL", value: path }], { limit: 1 }),
      this.client.getDoc(`${this.folders()}/${encodeDataKey(path)}`),
      this.underPrefix(this.notes(), path),
    ]);
    if (noteAt.length > 0 || folderDoc !== null || under.length > 0) {
      throw new ConflictError(`"${path}" already exists`);
    }
  }

  /** Apply ops in commits of ≤ BATCH_LIMIT (atomic within one commit, like the app). */
  private async commit(ops: FirestoreWrite[]): Promise<void> {
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
      await this.client.commit(ops.slice(i, i + BATCH_LIMIT));
    }
  }

  private checkSize(target: string, text: string): void {
    const bytes = byteLength(text);
    if (bytes > MAX_PAYLOAD_BYTES) {
      throw new PayloadTooLargeError(target, bytes, MAX_PAYLOAD_BYTES);
    }
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Firestore auto-id style (20 chars), generated client-side for atomic creates. */
function newNoteId(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let id = "";
  for (const b of bytes) id += NOTE_CHARS[b % NOTE_CHARS.length];
  return id;
}
