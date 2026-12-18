/**
 * Personal Access Tokens (PATs) and shared crypto helpers for OAuth tokens.
 *
 * Plaintext tokens are returned once at creation and never persisted. Only the
 * SHA-256 hex digest is stored (used as the Firestore document ID so lookup is
 * a single GET with zero queries).
 */

import { FirestoreClient } from "./firestore";
import { AGENT_SCOPES, normalizeStoredScopes, type Scope } from "./scopes";
import type { AuthedUser } from "./auth";

export const PAT_PREFIX = "cnt_pat_";
export const OAUTH_ACCESS_PREFIX = "cnt_oa_";
export const OAUTH_REFRESH_PREFIX = "cnt_or_";
export const OAUTH_CODE_PREFIX = "cnt_oc_";

export const API_TOKENS_COLLECTION = "api_tokens";

export interface StoredTokenRecord {
  id: string;
  uid: string;
  label: string;
  scopes: Scope[];
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface CreatedToken {
  id: string;
  token: string;
  label: string;
  scopes: Scope[];
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface TokenMetadata {
  id: string;
  label: string;
  scopes: Scope[];
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface TokenStore {
  create(input: { uid: string; label: string; scopes?: Scope[]; expiresInDays?: number | null; now?: number }): Promise<CreatedToken>;
  list(uid: string): Promise<TokenMetadata[]>;
  revoke(uid: string, tokenId: string, now?: number): Promise<boolean>;
  verify(token: string, now?: number): Promise<AuthedUser | null>;
}

// ── Crypto helpers (Web Crypto API — works identically on Workers & Node 22) ──

export function randomToken(prefix: string, bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return `${prefix}${toBase64Url(buf)}`;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return toBase64Url(new Uint8Array(digest));
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Constant-time string equality check (for PKCE challenges, secrets, etc.). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function tokenIdFromHash(hashHex: string): string {
  return hashHex.slice(0, 16);
}

function toMetadata(rec: StoredTokenRecord): TokenMetadata {
  return {
    id: rec.id,
    label: rec.label,
    scopes: rec.scopes,
    prefix: rec.prefix,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    revokedAt: rec.revokedAt,
  };
}

function isExpired(expiresAt: string | null, nowMs: number): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) ? parsed <= nowMs : true;
}

function makeRecord(input: {
  hashHex: string;
  token: string;
  uid: string;
  label: string;
  scopes?: Scope[];
  expiresInDays?: number | null;
  now?: number;
}): StoredTokenRecord {
  const nowMs = input.now ?? Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt =
    typeof input.expiresInDays === "number" && input.expiresInDays > 0
      ? new Date(nowMs + input.expiresInDays * 86_400_000).toISOString()
      : null;
  return {
    id: tokenIdFromHash(input.hashHex),
    uid: input.uid,
    label: input.label.trim().slice(0, 120) || "Agent token",
    scopes: input.scopes && input.scopes.length > 0 ? [...input.scopes] : [...AGENT_SCOPES],
    prefix: `${input.token.slice(0, 12)}…`,
    createdAt,
    expiresAt,
    revokedAt: null,
  };
}

// ── Firestore-backed store (top-level `api_tokens/{hash}`, denied to client SDKs) ──

export class FirestoreTokenStore implements TokenStore {
  constructor(private readonly client: FirestoreClient) {}

  async create(input: {
    uid: string;
    label: string;
    scopes?: Scope[];
    expiresInDays?: number | null;
    now?: number;
  }): Promise<CreatedToken> {
    const token = randomToken(PAT_PREFIX);
    const hashHex = await sha256Hex(token);
    const record = makeRecord({ ...input, hashHex, token });
    await this.client.patchDoc(`${API_TOKENS_COLLECTION}/${hashHex}`, {
      id: record.id,
      uid: record.uid,
      label: record.label,
      scopes: record.scopes,
      prefix: record.prefix,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      revokedAt: null,
    });
    return {
      id: record.id,
      token,
      label: record.label,
      scopes: record.scopes,
      prefix: record.prefix,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  async list(uid: string): Promise<TokenMetadata[]> {
    const docs = await this.client.runQuery("", API_TOKENS_COLLECTION, [
      { field: "uid", op: "EQUAL", value: uid },
    ]);
    return docs
      .map((doc) => docToRecord(doc.fields))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(toMetadata);
  }

  async revoke(uid: string, tokenId: string, now = Date.now()): Promise<boolean> {
    const docs = await this.client.runQuery("", API_TOKENS_COLLECTION, [
      { field: "uid", op: "EQUAL", value: uid },
      { field: "id", op: "EQUAL", value: tokenId },
    ], { limit: 1 });
    const match = docs[0];
    if (!match) return false;
    const record = docToRecord(match.fields);
    if (record.revokedAt) return true;
    await this.client.patchDoc(`${API_TOKENS_COLLECTION}/${match.id}`, {
      ...match.fields,
      revokedAt: new Date(now).toISOString(),
    });
    return true;
  }

  async verify(token: string, now = Date.now()): Promise<AuthedUser | null> {
    if (!token.startsWith(PAT_PREFIX)) return null;
    const hashHex = await sha256Hex(token);
    const doc = await this.client.getDoc(`${API_TOKENS_COLLECTION}/${hashHex}`);
    if (!doc) return null;
    const record = docToRecord(doc);
    if (!record.uid || record.revokedAt || isExpired(record.expiresAt, now)) return null;
    return { uid: record.uid, scopes: record.scopes, authMethod: "pat", tokenId: record.id };
  }
}

function docToRecord(fields: Record<string, unknown>): StoredTokenRecord {
  return {
    id: String(fields.id ?? ""),
    uid: String(fields.uid ?? ""),
    label: String(fields.label ?? ""),
    scopes: normalizeStoredScopes(fields.scopes),
    prefix: String(fields.prefix ?? ""),
    createdAt: String(fields.createdAt ?? ""),
    expiresAt: typeof fields.expiresAt === "string" && fields.expiresAt ? fields.expiresAt : null,
    revokedAt: typeof fields.revokedAt === "string" && fields.revokedAt ? fields.revokedAt : null,
  };
}

// ── In-memory store (unit & integration tests) ───────────────────────────────

export class MemoryTokenStore implements TokenStore {
  private readonly records = new Map<string, StoredTokenRecord>();

  async create(input: {
    uid: string;
    label: string;
    scopes?: Scope[];
    expiresInDays?: number | null;
    now?: number;
  }): Promise<CreatedToken> {
    const token = randomToken(PAT_PREFIX);
    const hashHex = await sha256Hex(token);
    const record = makeRecord({ ...input, hashHex, token });
    this.records.set(hashHex, record);
    return {
      id: record.id,
      token,
      label: record.label,
      scopes: record.scopes,
      prefix: record.prefix,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  async list(uid: string): Promise<TokenMetadata[]> {
    return [...this.records.values()]
      .filter((rec) => rec.uid === uid)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(toMetadata);
  }

  async revoke(uid: string, tokenId: string, now = Date.now()): Promise<boolean> {
    for (const [hash, rec] of this.records) {
      if (rec.uid === uid && rec.id === tokenId) {
        if (!rec.revokedAt) {
          this.records.set(hash, { ...rec, revokedAt: new Date(now).toISOString() });
        }
        return true;
      }
    }
    return false;
  }

  async verify(token: string, now = Date.now()): Promise<AuthedUser | null> {
    if (!token.startsWith(PAT_PREFIX)) return null;
    const hashHex = await sha256Hex(token);
    const rec = this.records.get(hashHex);
    if (!rec || rec.revokedAt || isExpired(rec.expiresAt, now)) return null;
    return { uid: rec.uid, scopes: rec.scopes, authMethod: "pat", tokenId: rec.id };
  }
}
