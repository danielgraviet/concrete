/** Worker bindings. Secrets and vars are documented in wrangler.toml and README.md. */
export interface Env {
  FIREBASE_PROJECT_ID: string;
  ALLOWED_ORIGINS?: string;
  /** Secret: the full Firebase service-account private-key JSON on one line. */
  FIREBASE_SERVICE_ACCOUNT?: string;
  /** REST base override (Firestore emulator for local dev). */
  FIRESTORE_API_BASE?: string;
}

import { parseServiceAccount, type ServiceAccount } from "./googleauth";

export interface Config {
  firebaseProjectId: string;
  allowedOrigins: string[];
  /** Present when the worker can reach Firestore (service account or emulator). */
  serviceAccount: ServiceAccount | null;
  /** Documents REST base, e.g. https://firestore.googleapis.com or an emulator URL. */
  firestoreApiBase: string;
}

export const DEFAULT_FIRESTORE_BASE = "https://firestore.googleapis.com";

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function loadConfig(env: Env): Config {
  const rawAccount = (env.FIREBASE_SERVICE_ACCOUNT ?? "").trim();
  const serviceAccount = rawAccount ? parseServiceAccount(rawAccount) : null;
  return {
    firebaseProjectId: (env.FIREBASE_PROJECT_ID ?? "").trim(),
    allowedOrigins: list(env.ALLOWED_ORIGINS),
    serviceAccount,
    firestoreApiBase: (env.FIRESTORE_API_BASE ?? "").trim().replace(/\/$/, "") || DEFAULT_FIRESTORE_BASE,
  };
}

/** True when routes that need Firestore should answer 503 instead of failing per request. */
export function hasVaultAccess(config: Config): boolean {
  return config.serviceAccount !== null || config.firestoreApiBase !== DEFAULT_FIRESTORE_BASE;
}
