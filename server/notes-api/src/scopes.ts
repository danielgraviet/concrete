/**
 * Scopes enforced across HTTP routes and MCP tools.
 *
 * - `read`: read notes, search, vault overview, context, brief, gaps, signals
 * - `write`: create, update, rename, and delete notes
 * - `signals`: append and delete learning signals (write-back from agents)
 * - `admin`: manage Personal Access Tokens (Firebase ID token only by default)
 */
export type Scope = "read" | "write" | "signals" | "admin";

export const ALL_SCOPES: readonly Scope[] = ["read", "write", "signals", "admin"];
export const AGENT_SCOPES: readonly Scope[] = ["read", "write", "signals"];

const VALID_SCOPE_SET = new Set<string>(ALL_SCOPES);
const AGENT_SCOPE_SET = new Set<string>(AGENT_SCOPES);

export function hasScope(granted: readonly Scope[] | undefined, required: Scope): boolean {
  // Callers without an explicit scope list (legacy Firebase verifiers in tests)
  // represent the full workspace owner.
  if (!granted) return true;
  return granted.includes(required);
}

/** Validate and deduplicate requested agent scopes (never allows minting `admin`). */
export function parseAgentScopes(input: unknown, fallback: readonly Scope[] = AGENT_SCOPES): Scope[] {
  if (input === undefined || input === null) return [...fallback];
  const raw = Array.isArray(input)
    ? input.filter((s): s is string => typeof s === "string")
    : typeof input === "string"
      ? input.split(/[\s,]+/).filter(Boolean)
      : [];
  if (raw.length === 0) return [...fallback];
  const out: Scope[] = [];
  for (const item of raw) {
    const trimmed = item.trim().toLowerCase();
    if (!AGENT_SCOPE_SET.has(trimmed)) continue;
    if (!out.includes(trimmed as Scope)) out.push(trimmed as Scope);
  }
  return out.length > 0 ? out : [];
}

/** Filter unknown strings when reading scopes back from storage. */
export function normalizeStoredScopes(input: unknown): Scope[] {
  if (!Array.isArray(input)) return [...AGENT_SCOPES];
  return input.filter((s): s is Scope => typeof s === "string" && VALID_SCOPE_SET.has(s));
}

export function formatScope(scopes: readonly Scope[]): string {
  return scopes.join(" ");
}
