/** Worker bindings. Secrets and vars are documented in wrangler.toml and README.md. */
export interface Env {
  FIREBASE_PROJECT_ID: string;
  ALLOWED_ORIGINS?: string;
  /** Secret: the full Firebase service-account private-key JSON on one line. */
  FIREBASE_SERVICE_ACCOUNT?: string;
  /** REST base override (Firestore emulator for local dev). */
  FIRESTORE_API_BASE?: string;
  /** Optional public origin override for OAuth metadata & OpenAPI servers[]. */
  PUBLIC_URL?: string;
  /** Optional Concrete web app URL shown on the OAuth consent page. */
  CONCRETE_APP_URL?: string;
  /** Optional PostHog project token for MCP analytics; analytics stays off when unset. */
  POSTHOG_PROJECT_TOKEN?: string;
  /** Optional PostHog ingestion host for MCP analytics. */
  POSTHOG_HOST?: string;
}

import { parseServiceAccount, type ServiceAccount } from "./googleauth";

export interface Config {
  firebaseProjectId: string;
  allowedOrigins: string[];
  /** Present when the worker can reach Firestore (service account or emulator). */
  serviceAccount: ServiceAccount | null;
  /** Documents REST base, e.g. https://firestore.googleapis.com or an emulator URL. */
  firestoreApiBase: string;
  /** Optional canonical external URL (falls back to request origin when unset). */
  publicUrl?: string;
  /** Concrete web app URL (for consent screen guidance). */
  appUrl?: string;
}

export const DEFAULT_FIRESTORE_BASE = "https://firestore.googleapis.com";
export const DEFAULT_APP_URL = "https://app.useconcrete.app";

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(env: Env): Config {
  const rawAccount = (env.FIREBASE_SERVICE_ACCOUNT ?? "").trim();
  const serviceAccount = rawAccount ? parseServiceAccount(rawAccount) : null;
  const publicUrl = (env.PUBLIC_URL ?? "").trim().replace(/\/$/, "") || undefined;
  const appUrl = (env.CONCRETE_APP_URL ?? "").trim().replace(/\/$/, "") || DEFAULT_APP_URL;
  return {
    firebaseProjectId: (env.FIREBASE_PROJECT_ID ?? "").trim(),
    allowedOrigins: list(env.ALLOWED_ORIGINS),
    serviceAccount,
    firestoreApiBase: (env.FIRESTORE_API_BASE ?? "").trim().replace(/\/$/, "") || DEFAULT_FIRESTORE_BASE,
    ...(publicUrl ? { publicUrl } : {}),
    appUrl,
  };
}

/** True when routes that need Firestore should answer 503 instead of failing per request. */
export function hasVaultAccess(config: Config): boolean {
  return config.serviceAccount !== null || config.firestoreApiBase !== DEFAULT_FIRESTORE_BASE;
}
