import { CloudError } from "../../../src/backend/cloud/errors";
import { FirestoreError } from "./firestore";
import { GoogleAuthError } from "./googleauth";

export interface MappedResponse {
  status: number;
  body: Record<string, unknown>;
}

/** Raised by route handlers for request-level failures (bad body, oversize, …). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "ApiError";
  }
}

/**
 * Maps a thrown error to a stable JSON error response. Typed CloudErrors carry
 * user-safe messages from the repo layer; anything else hides its details.
 */
export function mapError(err: unknown): MappedResponse {
  if (err instanceof ApiError) {
    return {
      status: err.status,
      body: err.message !== err.code ? { error: err.code, message: err.message } : { error: err.code },
    };
  }
  if (err instanceof CloudError) {
    switch (err.code) {
      case "not-found":
        return { status: 404, body: { error: "not_found", message: err.message } };
      case "conflict":
        return { status: 409, body: { error: "conflict", message: err.message } };
      case "invalid-path":
        return { status: 400, body: { error: "invalid_path", message: err.message } };
      case "payload-too-large":
        return { status: 413, body: { error: "payload_too_large", message: err.message } };
      case "permission":
        return { status: 403, body: { error: "forbidden", message: err.message } };
    }
  }
  if (err instanceof GoogleAuthError) {
    // Never include the service-account material in a response.
    return { status: 500, body: { error: "vault_auth_failed", message: "Server-side vault credentials are not usable." } };
  }
  if (err instanceof FirestoreError) {
    if (err.status === 404) return { status: 404, body: { error: "not_found", message: "Nothing exists at that path." } };
    if (err.status === 409) return { status: 409, body: { error: "conflict", message: "That path already exists." } };
    if (err.status === 403 || err.status === 401) {
      return { status: 500, body: { error: "vault_auth_failed", message: "Server cannot access Firestore (check the service account)." } };
    }
  }
  return { status: 500, body: { error: "internal_error", message: "Unexpected server error." } };
}
