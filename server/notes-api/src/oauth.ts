/**
 * Standards-compliant OAuth 2.1 + PKCE authorization server for Remote MCP
 * clients (ChatGPT, Claude, Codex) and Custom GPT Actions.
 *
 * Implements:
 * - RFC 9728: `/.well-known/oauth-protected-resource`
 * - RFC 8414: `/.well-known/oauth-authorization-server`
 * - RFC 7591: `POST /oauth/register` (dynamic client registration)
 * - RFC 7636: `GET/POST /oauth/authorize` + `POST /oauth/token` (S256 PKCE)
 * - Rotating refresh tokens + `POST /oauth/revoke` (RFC 7009)
 *
 * All authorization codes, access tokens, and refresh tokens are stored as
 * SHA-256 hashes (plaintext tokens never touch Firestore).
 */

import { AuthError, bearerToken, type AuthedUser, type TokenVerifier } from "./auth";
import { FirestoreClient } from "./firestore";
import { json, type Cors } from "./http";
import { AGENT_SCOPES, formatScope, normalizeStoredScopes, parseAgentScopes, type Scope } from "./scopes";
import {
  OAUTH_ACCESS_PREFIX,
  OAUTH_CODE_PREFIX,
  OAUTH_REFRESH_PREFIX,
  randomToken,
  sha256Base64Url,
  sha256Hex,
  timingSafeEqual,
} from "./tokens";

export const OAUTH_CLIENTS_COLLECTION = "oauth_clients";
export const OAUTH_CODES_COLLECTION = "oauth_codes";
export const OAUTH_ACCESS_COLLECTION = "oauth_access";
export const OAUTH_REFRESH_COLLECTION = "oauth_refresh";

const AUTH_CODE_TTL_MS = 5 * 60_000;          // 5 minutes
const ACCESS_TOKEN_TTL_SEC = 3600;            // 1 hour
const REFRESH_TOKEN_TTL_MS = 90 * 86_400_000; // 90 days

// ── Types ────────────────────────────────────────────────────────────────────

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: string;
  createdAt: string;
}

export interface OAuthCodeRecord {
  uid: string;
  clientId: string;
  redirectUri: string;
  scopes: Scope[];
  codeChallenge: string;
  codeChallengeMethod: "S256";
  expiresAt: string;
  usedAt: string | null;
}

export interface OAuthAccessRecord {
  uid: string;
  clientId: string;
  scopes: Scope[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface OAuthRefreshRecord {
  uid: string;
  clientId: string;
  scopes: Scope[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface OAuthStore {
  putClient(client: OAuthClientRecord): Promise<void>;
  getClient(clientId: string): Promise<OAuthClientRecord | null>;
  putCode(codeHash: string, record: OAuthCodeRecord): Promise<void>;
  consumeCode(codeHash: string, now: number): Promise<OAuthCodeRecord | null>;
  putAccess(accessHash: string, record: OAuthAccessRecord): Promise<void>;
  getAccess(accessHash: string): Promise<OAuthAccessRecord | null>;
  revokeAccess(accessHash: string, now: number): Promise<void>;
  putRefresh(refreshHash: string, record: OAuthRefreshRecord): Promise<void>;
  getRefresh(refreshHash: string): Promise<OAuthRefreshRecord | null>;
  revokeRefresh(refreshHash: string, now: number): Promise<void>;
}

// ── Firestore implementation ─────────────────────────────────────────────────

export class FirestoreOAuthStore implements OAuthStore {
  constructor(private readonly client: FirestoreClient) {}

  async putClient(client: OAuthClientRecord): Promise<void> {
    await this.client.patchDoc(`${OAUTH_CLIENTS_COLLECTION}/${client.clientId}`, { ...client });
  }

  async getClient(clientId: string): Promise<OAuthClientRecord | null> {
    if (!isSafeDocId(clientId)) return null;
    const doc = await this.client.getDoc(`${OAUTH_CLIENTS_COLLECTION}/${clientId}`);
    if (!doc) return null;
    return {
      clientId: String(doc.clientId ?? clientId),
      clientName: String(doc.clientName ?? ""),
      redirectUris: stringArray(doc.redirectUris),
      grantTypes: stringArray(doc.grantTypes),
      responseTypes: stringArray(doc.responseTypes),
      tokenEndpointAuthMethod: String(doc.tokenEndpointAuthMethod ?? "none"),
      createdAt: String(doc.createdAt ?? ""),
    };
  }

  async putCode(codeHash: string, record: OAuthCodeRecord): Promise<void> {
    await this.client.patchDoc(`${OAUTH_CODES_COLLECTION}/${codeHash}`, { ...record });
  }

  async consumeCode(codeHash: string, now: number): Promise<OAuthCodeRecord | null> {
    const doc = await this.client.getDoc(`${OAUTH_CODES_COLLECTION}/${codeHash}`);
    if (!doc) return null;
    const record: OAuthCodeRecord = {
      uid: String(doc.uid ?? ""),
      clientId: String(doc.clientId ?? ""),
      redirectUri: String(doc.redirectUri ?? ""),
      scopes: normalizeStoredScopes(doc.scopes),
      codeChallenge: String(doc.codeChallenge ?? ""),
      codeChallengeMethod: "S256",
      expiresAt: String(doc.expiresAt ?? ""),
      usedAt: typeof doc.usedAt === "string" && doc.usedAt ? doc.usedAt : null,
    };
    if (record.usedAt || isExpired(record.expiresAt, now)) return null;
    await this.client.patchDoc(`${OAUTH_CODES_COLLECTION}/${codeHash}`, {
      ...record,
      usedAt: new Date(now).toISOString(),
    });
    return record;
  }

  async putAccess(accessHash: string, record: OAuthAccessRecord): Promise<void> {
    await this.client.patchDoc(`${OAUTH_ACCESS_COLLECTION}/${accessHash}`, { ...record });
  }

  async getAccess(accessHash: string): Promise<OAuthAccessRecord | null> {
    const doc = await this.client.getDoc(`${OAUTH_ACCESS_COLLECTION}/${accessHash}`);
    if (!doc) return null;
    return {
      uid: String(doc.uid ?? ""),
      clientId: String(doc.clientId ?? ""),
      scopes: normalizeStoredScopes(doc.scopes),
      createdAt: String(doc.createdAt ?? ""),
      expiresAt: String(doc.expiresAt ?? ""),
      revokedAt: typeof doc.revokedAt === "string" && doc.revokedAt ? doc.revokedAt : null,
    };
  }

  async revokeAccess(accessHash: string, now: number): Promise<void> {
    const existing = await this.getAccess(accessHash);
    if (!existing || existing.revokedAt) return;
    await this.client.patchDoc(`${OAUTH_ACCESS_COLLECTION}/${accessHash}`, {
      ...existing,
      revokedAt: new Date(now).toISOString(),
    });
  }

  async putRefresh(refreshHash: string, record: OAuthRefreshRecord): Promise<void> {
    await this.client.patchDoc(`${OAUTH_REFRESH_COLLECTION}/${refreshHash}`, { ...record });
  }

  async getRefresh(refreshHash: string): Promise<OAuthRefreshRecord | null> {
    const doc = await this.client.getDoc(`${OAUTH_REFRESH_COLLECTION}/${refreshHash}`);
    if (!doc) return null;
    return {
      uid: String(doc.uid ?? ""),
      clientId: String(doc.clientId ?? ""),
      scopes: normalizeStoredScopes(doc.scopes),
      createdAt: String(doc.createdAt ?? ""),
      expiresAt: String(doc.expiresAt ?? ""),
      revokedAt: typeof doc.revokedAt === "string" && doc.revokedAt ? doc.revokedAt : null,
    };
  }

  async revokeRefresh(refreshHash: string, now: number): Promise<void> {
    const existing = await this.getRefresh(refreshHash);
    if (!existing || existing.revokedAt) return;
    await this.client.patchDoc(`${OAUTH_REFRESH_COLLECTION}/${refreshHash}`, {
      ...existing,
      revokedAt: new Date(now).toISOString(),
    });
  }
}

// ── In-memory implementation (tests) ─────────────────────────────────────────

export class MemoryOAuthStore implements OAuthStore {
  readonly clients = new Map<string, OAuthClientRecord>();
  readonly codes = new Map<string, OAuthCodeRecord>();
  readonly access = new Map<string, OAuthAccessRecord>();
  readonly refresh = new Map<string, OAuthRefreshRecord>();

  async putClient(client: OAuthClientRecord) {
    this.clients.set(client.clientId, { ...client, redirectUris: [...client.redirectUris] });
  }
  async getClient(clientId: string) {
    return this.clients.get(clientId) ?? null;
  }
  async putCode(codeHash: string, record: OAuthCodeRecord) {
    this.codes.set(codeHash, { ...record });
  }
  async consumeCode(codeHash: string, now: number) {
    const rec = this.codes.get(codeHash);
    if (!rec || rec.usedAt || isExpired(rec.expiresAt, now)) return null;
    this.codes.set(codeHash, { ...rec, usedAt: new Date(now).toISOString() });
    return rec;
  }
  async putAccess(accessHash: string, record: OAuthAccessRecord) {
    this.access.set(accessHash, { ...record });
  }
  async getAccess(accessHash: string) {
    return this.access.get(accessHash) ?? null;
  }
  async revokeAccess(accessHash: string, now: number) {
    const rec = this.access.get(accessHash);
    if (rec && !rec.revokedAt) this.access.set(accessHash, { ...rec, revokedAt: new Date(now).toISOString() });
  }
  async putRefresh(refreshHash: string, record: OAuthRefreshRecord) {
    this.refresh.set(refreshHash, { ...record });
  }
  async getRefresh(refreshHash: string) {
    return this.refresh.get(refreshHash) ?? null;
  }
  async revokeRefresh(refreshHash: string, now: number) {
    const rec = this.refresh.get(refreshHash);
    if (rec && !rec.revokedAt) this.refresh.set(refreshHash, { ...rec, revokedAt: new Date(now).toISOString() });
  }
}

// ── Access-token verification helper ─────────────────────────────────────────

export function createOAuthAccessVerifier(store: OAuthStore, now: () => number = () => Date.now()) {
  return async (token: string): Promise<AuthedUser | null> => {
    if (!token.startsWith(OAUTH_ACCESS_PREFIX)) return null;
    const hash = await sha256Hex(token);
    const rec = await store.getAccess(hash);
    if (!rec || !rec.uid || rec.revokedAt || isExpired(rec.expiresAt, now())) return null;
    return { uid: rec.uid, scopes: rec.scopes, authMethod: "oauth", tokenId: hash.slice(0, 16) };
  };
}

// ── Route handler ────────────────────────────────────────────────────────────

export interface OAuthDeps {
  store: OAuthStore;
  supportsConsent?: (url: URL) => Promise<boolean>;
  /** Strictly verifies a Firebase ID token (cannot mint codes from PATs/OAuth). */
  verifyFirebase: TokenVerifier;
  issuer: string;
  appUrl: string;
  cors: Cors;
  now?: () => number;
}

export async function handleOAuthRoute(req: Request, url: URL, deps: OAuthDeps): Promise<Response | null> {
  const { pathname } = url;
  const { issuer, cors } = deps;

  if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
    return json(200, {
      resource: `${issuer}/mcp`,
      authorization_servers: [issuer],
      scopes_supported: [...AGENT_SCOPES],
      bearer_methods_supported: ["header"],
    }, cors);
  }

  if (pathname === "/.well-known/oauth-authorization-server" || pathname === "/.well-known/openid-configuration") {
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" }, cors);
    return json(200, {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      scopes_supported: [...AGENT_SCOPES],
      service_documentation: `${issuer}/openapi.json`,
    }, cors);
  }

  if (pathname === "/oauth/register") {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" }, cors);
    return registerClient(req, deps);
  }

  if (pathname === "/oauth/authorize") {
    if (req.method === "GET") return renderAuthorizePage(url, deps, req.headers.get("accept")?.includes("application/json"));
    if (req.method === "POST") return submitAuthorize(req, deps);
    return json(405, { error: "method_not_allowed" }, cors);
  }

  if (pathname === "/oauth/token") {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" }, cors);
    return exchangeToken(req, deps);
  }

  if (pathname === "/oauth/revoke") {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" }, cors);
    return revokeToken(req, deps);
  }

  return null;
}

// ── RFC 7591 Dynamic Client Registration ─────────────────────────────────────

async function registerClient(req: Request, deps: OAuthDeps): Promise<Response> {
  const { store, cors } = deps;
  const now = deps.now?.() ?? Date.now();
  const body = await readBody(req);
  const rawUris = body.redirect_uris;
  if (!Array.isArray(rawUris) || rawUris.length === 0) {
    return oauthError(400, "invalid_client_metadata", "redirect_uris must be a non-empty array.", cors);
  }
  const redirectUris: string[] = [];
  for (const item of rawUris) {
    if (typeof item !== "string" || !isAllowedRedirectUri(item)) {
      return oauthError(400, "invalid_redirect_uri", `Unsupported redirect_uri: ${String(item)}`, cors);
    }
    if (!redirectUris.includes(item)) redirectUris.push(item);
  }
  const clientId = randomToken("cli_", 18);
  const clientName = typeof body.client_name === "string" ? body.client_name.trim().slice(0, 120) : "MCP Client";
  const record: OAuthClientRecord = {
    clientId,
    clientName: clientName || "MCP Client",
    redirectUris,
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none",
    createdAt: new Date(now).toISOString(),
  };
  await store.putClient(record);
  return json(201, {
    client_id: record.clientId,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: record.clientName,
    redirect_uris: record.redirectUris,
    grant_types: record.grantTypes,
    response_types: record.responseTypes,
    token_endpoint_auth_method: record.tokenEndpointAuthMethod,
  }, cors);
}

// ── Authorization endpoint (GET consent HTML + POST approval) ───────────────

async function validateAuthorizeParams(params: URLSearchParams, store: OAuthStore): Promise<
  | {
      ok: true;
      client: OAuthClientRecord;
      redirectUri: string;
      state: string;
      scopes: Scope[];
      codeChallenge: string;
    }
  | { ok: false; error: string; description: string }
> {
  const responseType = params.get("response_type") ?? "";
  if (responseType !== "code") {
    return { ok: false, error: "unsupported_response_type", description: 'response_type must be "code".' };
  }
  const clientId = params.get("client_id") ?? "";
  const client = clientId ? await store.getClient(clientId) : null;
  if (!client) {
    return { ok: false, error: "invalid_client", description: "Unknown client_id." };
  }
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    return { ok: false, error: "invalid_request", description: "redirect_uri does not match registered URIs." };
  }
  const method = params.get("code_challenge_method") ?? "";
  const challenge = params.get("code_challenge") ?? "";
  if (method !== "S256" || challenge.length < 43) {
    return { ok: false, error: "invalid_request", description: "PKCE code_challenge with method S256 is required." };
  }
  const requestedScopes = parseAgentScopes(params.get("scope"), ["read"]);
  if (requestedScopes.length === 0) {
    return { ok: false, error: "invalid_scope", description: "No supported scopes requested." };
  }
  return {
    ok: true,
    client,
    redirectUri,
    state: params.get("state") ?? "",
    scopes: requestedScopes,
    codeChallenge: challenge,
  };
}

async function renderAuthorizePage(url: URL, deps: OAuthDeps, asJson = false): Promise<Response> {
  const validated = await validateAuthorizeParams(url.searchParams, deps.store);
  if (!validated.ok) {
    return oauthError(400, validated.error, validated.description, deps.cors);
  }
  // Return only validated metadata, never a token. The app uses this same
  // endpoint again on submission so the consent view and grant agree.
  if (asJson) {
    return json(200, {
      clientName: validated.client.clientName,
      redirectUri: validated.redirectUri,
      scopes: validated.scopes,
    }, { ...deps.cors, "cache-control": "no-store" });
  }
  const connect = new URL("/connect", deps.appUrl);
  const ready = await deps.supportsConsent?.(connect).catch(() => false);
  if (ready) {
    connect.hash = new URLSearchParams({
      response_type: "code", client_id: validated.client.clientId, redirect_uri: validated.redirectUri,
      state: validated.state, scope: formatScope(validated.scopes), code_challenge: validated.codeChallenge,
      code_challenge_method: "S256",
    }).toString();
    return new Response(null, { status: 302, headers: {
      location: connect.href, "cache-control": "no-store", "referrer-policy": "no-referrer",
    } });
  }
  const html = consentHtml({
    clientName: validated.client.clientName,
    clientId: validated.client.clientId,
    redirectUri: validated.redirectUri,
    state: validated.state,
    scope: formatScope(validated.scopes),
    codeChallenge: validated.codeChallenge,
    appUrl: deps.appUrl,
  });
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
      ...deps.cors,
    },
  });
}

async function submitAuthorize(req: Request, deps: OAuthDeps): Promise<Response> {
  const now = deps.now?.() ?? Date.now();
  const body = await readBody(req);
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) {
    if (typeof v === "string") params.set(k, v);
  }
  const validated = await validateAuthorizeParams(params, deps.store);
  if (!validated.ok) {
    return oauthError(400, validated.error, validated.description, deps.cors);
  }

  const wantsJson = (req.headers.get("accept") ?? "").includes("application/json");
  const decision = typeof body.decision === "string" ? body.decision : "approve";
  if (decision === "deny") {
    const denied = appendRedirectParams(validated.redirectUri, {
      error: "access_denied",
      ...(validated.state ? { state: validated.state } : {}),
    });
    return wantsJson
      ? json(200, { redirect_uri: denied, error: "access_denied" }, deps.cors)
      : redirect(denied, deps.cors);
  }

  const idToken =
    bearerToken(req) ??
    (typeof body.id_token === "string" ? body.id_token.trim() : "");
  if (!idToken) {
    return oauthError(401, "invalid_request", "A Firebase ID token is required to approve access.", deps.cors);
  }
  let uid: string;
  try {
    ({ uid } = await deps.verifyFirebase(idToken));
  } catch (err) {
    if (err instanceof AuthError) {
      return oauthError(401, "access_denied", "Invalid or expired Firebase ID token.", deps.cors);
    }
    throw err;
  }

  const code = randomToken(OAUTH_CODE_PREFIX, 32);
  const codeHash = await sha256Hex(code);
  await deps.store.putCode(codeHash, {
    uid,
    clientId: validated.client.clientId,
    redirectUri: validated.redirectUri,
    scopes: validated.scopes,
    codeChallenge: validated.codeChallenge,
    codeChallengeMethod: "S256",
    expiresAt: new Date(now + AUTH_CODE_TTL_MS).toISOString(),
    usedAt: null,
  });

  const target = appendRedirectParams(validated.redirectUri, {
    code,
    ...(validated.state ? { state: validated.state } : {}),
  });
  if (wantsJson) {
    return json(200, { code, state: validated.state || undefined, redirect_uri: target }, deps.cors);
  }
  return redirect(target, deps.cors);
}

// ── Token endpoint (authorization_code & refresh_token) ──────────────────────

async function exchangeToken(req: Request, deps: OAuthDeps): Promise<Response> {
  const { store, cors } = deps;
  const now = deps.now?.() ?? Date.now();
  const body = await readBody(req);
  const grantType = typeof body.grant_type === "string" ? body.grant_type : "";
  const clientId = typeof body.client_id === "string" ? body.client_id : "";

  if (grantType === "authorization_code") {
    const code = typeof body.code === "string" ? body.code : "";
    const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
    const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier : "";
    if (!code || !redirectUri || !codeVerifier) {
      return oauthError(400, "invalid_request", "Missing code, redirect_uri, or code_verifier.", cors);
    }
    const codeHash = await sha256Hex(code);
    const rec = await store.consumeCode(codeHash, now);
    if (!rec) {
      return oauthError(400, "invalid_grant", "Authorization code is invalid, expired, or already used.", cors);
    }
    if (clientId && rec.clientId !== clientId) {
      return oauthError(400, "invalid_grant", "client_id does not match authorization code.", cors);
    }
    if (rec.redirectUri !== redirectUri) {
      return oauthError(400, "invalid_grant", "redirect_uri does not match authorization code.", cors);
    }
    const computed = await sha256Base64Url(codeVerifier);
    if (!timingSafeEqual(computed, rec.codeChallenge)) {
      return oauthError(400, "invalid_grant", "PKCE code_verifier verification failed.", cors);
    }
    return issueTokenPair(store, rec.uid, rec.clientId, rec.scopes, now, cors);
  }

  if (grantType === "refresh_token") {
    const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
    if (!refreshToken) {
      return oauthError(400, "invalid_request", "Missing refresh_token.", cors);
    }
    const refreshHash = await sha256Hex(refreshToken);
    const rec = await store.getRefresh(refreshHash);
    if (!rec || rec.revokedAt || isExpired(rec.expiresAt, now)) {
      return oauthError(400, "invalid_grant", "Refresh token is invalid, revoked, or expired.", cors);
    }
    if (clientId && rec.clientId !== clientId) {
      return oauthError(400, "invalid_grant", "client_id does not match refresh token.", cors);
    }
    // Rotate: revoke old refresh token before issuing new pair.
    await store.revokeRefresh(refreshHash, now);
    const requested = typeof body.scope === "string" ? parseAgentScopes(body.scope, rec.scopes) : rec.scopes;
    const narrowed = requested.filter((s) => rec.scopes.includes(s));
    const scopes = narrowed.length > 0 ? narrowed : rec.scopes;
    return issueTokenPair(store, rec.uid, rec.clientId, scopes, now, cors);
  }

  return oauthError(400, "unsupported_grant_type", `Unsupported grant_type: ${grantType || "(missing)"}`, cors);
}

async function issueTokenPair(
  store: OAuthStore,
  uid: string,
  clientId: string,
  scopes: Scope[],
  now: number,
  cors: Cors,
): Promise<Response> {
  const accessToken = randomToken(OAUTH_ACCESS_PREFIX, 32);
  const refreshToken = randomToken(OAUTH_REFRESH_PREFIX, 32);
  const createdAt = new Date(now).toISOString();
  const [accessHash, refreshHash] = await Promise.all([sha256Hex(accessToken), sha256Hex(refreshToken)]);
  await Promise.all([
    store.putAccess(accessHash, {
      uid,
      clientId,
      scopes,
      createdAt,
      expiresAt: new Date(now + ACCESS_TOKEN_TTL_SEC * 1000).toISOString(),
      revokedAt: null,
    }),
    store.putRefresh(refreshHash, {
      uid,
      clientId,
      scopes,
      createdAt,
      expiresAt: new Date(now + REFRESH_TOKEN_TTL_MS).toISOString(),
      revokedAt: null,
    }),
  ]);
  return new Response(
    JSON.stringify({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: formatScope(scopes),
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        pragma: "no-cache",
        ...cors,
      },
    },
  );
}

// ── RFC 7009 Revocation endpoint ─────────────────────────────────────────────

async function revokeToken(req: Request, deps: OAuthDeps): Promise<Response> {
  const now = deps.now?.() ?? Date.now();
  const body = await readBody(req);
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (token) {
    const hash = await sha256Hex(token);
    if (token.startsWith(OAUTH_ACCESS_PREFIX)) {
      await deps.store.revokeAccess(hash, now);
    } else if (token.startsWith(OAUTH_REFRESH_PREFIX)) {
      await deps.store.revokeRefresh(hash, now);
    }
  }
  return json(200, { ok: true }, deps.cors);
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function oauthError(status: number, error: string, errorDescription: string, cors: Cors): Response {
  return json(status, { error, error_description: errorDescription }, cors);
}

function redirect(location: string, cors: Cors): Response {
  return new Response(null, { status: 302, headers: { location, "cache-control": "no-store", ...cors } });
}

function appendRedirectParams(base: string, extra: Record<string, string>): string {
  const url = new URL(base);
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  return url.toString();
}

function isAllowedRedirectUri(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
    return true;
  }
  return false;
}

function isSafeDocId(id: string): boolean {
  return /^[A-Za-z0-9_-]{4,128}$/.test(id);
}

function isExpired(expiresAt: string, nowMs: number): boolean {
  const parsed = Date.parse(expiresAt);
  return !Number.isFinite(parsed) || parsed <= nowMs;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const raw = await req.text();
  if (!raw) return {};
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(raw);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    const params = new URLSearchParams(raw);
    const out: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) out[k] = v;
    return out;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function consentHtml(props: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  codeChallenge: string;
  appUrl: string;
}): string {
  const scopes = props.scope.split(/\s+/).filter(Boolean);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Authorize Concrete Access</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f6f6f4; color: #1a1a18; margin: 0; padding: 32px 16px; }
    main { max-width: 460px; margin: 0 auto; background: #fff; border: 1px solid #e2e2dd; border-radius: 12px; padding: 24px; box-shadow: 0 2px 10px rgba(0,0,0,0.04); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; line-height: 1.5; color: #4f4f4a; margin: 8px 0 16px; }
    ul { margin: 0 0 16px; padding-left: 20px; font-size: 14px; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    textarea { width: 100%; box-sizing: border-box; min-height: 78px; padding: 10px; border: 1px solid #cfcfc8; border-radius: 8px; font-family: ui-monospace, monospace; font-size: 12px; }
    .hint { font-size: 12px; color: #666660; margin: 6px 0 16px; }
    .actions { display: flex; gap: 10px; }
    summary { cursor: pointer; font-size: 13px; margin: 16px 0; }
    button { flex: 1; padding: 10px 14px; border-radius: 8px; border: 1px solid transparent; font-weight: 600; cursor: pointer; font-size: 14px; }
    .approve { background: #1a1a18; color: #fff; }
    .deny { background: #fff; color: #1a1a18; border-color: #cfcfc8; }
    code { background: #f0f0eb; padding: 1px 4px; border-radius: 4px; font-size: 12px; }
  </style>
</head>
<body>
  <main>
    <h1>Connect ${escapeHtml(props.clientName)} to Concrete</h1>
    <p>This app is requesting access to your Concrete workspace with these scopes:</p>
    <ul>
      ${scopes.map((s) => `<li><code>${escapeHtml(s)}</code></li>`).join("\n      ")}
    </ul>
    <p>Return to <strong>${escapeHtml(new URL(props.redirectUri).origin)}</strong> after approval.</p>
    <p>Browser sign-in is unavailable on this deployment. Try again later or use advanced sign-in.</p>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="client_id" value="${escapeHtml(props.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(props.redirectUri)}" />
      <input type="hidden" name="state" value="${escapeHtml(props.state)}" />
      <input type="hidden" name="scope" value="${escapeHtml(props.scope)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(props.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <details>
        <summary>Advanced sign-in with a Firebase ID token</summary>
        <label for="id_token">Your short-lived Concrete ID token</label>
        <input type="password" id="id_token" name="id_token" autocomplete="off" />
        <button class="approve" type="submit" name="decision" value="approve">Authorize</button>
      </details>
      <button class="deny" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
    </form>
  </main>
</body>
</html>`;
}
