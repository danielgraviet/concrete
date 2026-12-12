import { importPKCS8, SignJWT } from "jose";

/** The minimal service-account fields this worker needs. */
export interface ServiceAccount {
  client_email: string;
  private_key: string;
}

export class GoogleAuthError extends Error {}

/** Parses and validates the service-account JSON secret. Throws GoogleAuthError when unusable. */
export function parseServiceAccount(raw: string): ServiceAccount {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new GoogleAuthError("FIREBASE_SERVICE_ACCOUNT is not valid JSON");
  }
  const account = parsed as { client_email?: unknown; private_key?: unknown } | null;
  if (
    !account ||
    typeof account.client_email !== "string" ||
    !account.client_email.includes("@") ||
    typeof account.private_key !== "string" ||
    !account.private_key.includes("PRIVATE KEY")
  ) {
    throw new GoogleAuthError("FIREBASE_SERVICE_ACCOUNT must be a service-account key JSON with client_email and private_key");
  }
  return { client_email: account.client_email, private_key: account.private_key };
}

export const FIRESTORE_SCOPE = "https://www.googleapis.com/auth/datastore";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
/** Refresh this far ahead of expiry so no request hits a stale token mid-flight. */
const EXPIRY_MARGIN_MS = 60_000;

interface CachedToken {
  email: string;
  token: string;
  expiresAt: number;
}

/** Module scope: tokens survive across requests handled by one isolate. */
let cached: CachedToken | null = null;
const flights = new Map<string, Promise<CachedToken>>();

export function clearGoogleAuthCache(): void {
  cached = null;
  flights.clear();
}

interface TokenOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * A short-lived Google access token for the Firestore REST API, minted from the
 * service account (self-signed JWT → oauth2 token exchange, the same flow
 * firebase-admin uses). One in-flight exchange per account per isolate; results
 * are cached until shortly before expiry.
 */
export async function getAccessToken(sa: ServiceAccount, opts: TokenOptions = {}): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? (() => Date.now());

  if (cached && cached.email === sa.client_email && cached.expiresAt > now() + EXPIRY_MARGIN_MS) {
    return cached.token;
  }
  let exchange = flights.get(sa.client_email);
  if (!exchange) {
    exchange = exchangeToken(sa, fetchImpl, now);
    flights.set(sa.client_email, exchange);
    const cleanup = () => {
      if (flights.get(sa.client_email) === exchange) flights.delete(sa.client_email);
    };
    exchange.then(cleanup, cleanup);
  }
  const result = await exchange;
  cached = result;
  return result.token;
}

async function exchangeToken(sa: ServiceAccount, fetchImpl: typeof fetch, now: () => number): Promise<CachedToken> {
  let key: CryptoKey;
  try {
    key = await importPKCS8(sa.private_key, "RS256");
  } catch (err) {
    throw new GoogleAuthError(`service-account private key unusable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const iat = Math.floor(now() / 1000);
  const assertion = await new SignJWT({ scope: FIRESTORE_SCOPE })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(sa.client_email)
    .setSubject(sa.client_email)
    .setAudience(TOKEN_URL)
    .setIssuedAt(iat)
    .setExpirationTime(iat + 3600)
    .sign(key);

  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new GoogleAuthError(`token exchange failed (${response.status}): ${bodyText.slice(0, 200)}`);
  }
  let data: { access_token?: unknown; expires_in?: unknown };
  try {
    data = JSON.parse(bodyText);
  } catch {
    throw new GoogleAuthError("token exchange returned non-JSON");
  }
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new GoogleAuthError("token exchange response missing access_token");
  }
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : 3600;
  return { email: sa.client_email, token: data.access_token, expiresAt: now() + expiresIn * 1000 };
}
