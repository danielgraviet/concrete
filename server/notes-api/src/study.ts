/**
 * Vault-wide study state, summarized from the app's own storage format:
 *   .vault/srs-v2-manifest.json  { version, shards, days, quizzes, quizSyncAt }
 *   .vault/srs-v2-shard-XX.json  { version, shard, cards: { [id]: StoredCard } }
 *
 * Shapes are imported from the app so they cannot drift.
 */

import { studyDay } from "../../../src/learn/studyDay";
import { MANIFEST_FILE, shardFile } from "../../../src/learn/srsShards";
import type { StoredCard } from "../../../src/learn/types";

export interface SrsManifest {
  version?: number;
  shards?: number;
  days?: Record<string, { newSeen?: number; reviews?: number; again?: number }>;
  quizzes?: Record<string, { enabled?: boolean }>;
  quizSyncAt?: number;
}

export interface StudySummary {
  /** Active study days on record (lenient streak, like the app's progress panel). */
  streakDays: number;
  /** Total distinct study days ever recorded. */
  daysStudied: number;
  /** Sum of review log entries across all days. */
  totalReviews: number;
  /** Last study day with activity (`YYYY-MM-DD`), or null when never studied. */
  lastStudyDay: string | null;
}

export function parseManifest(raw: string | null): SrsManifest | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as SrsManifest;
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

/** Lenient streak: every recorded day up to today counts (missed days don't reset). */
export function summarizeStudy(manifest: SrsManifest | null, now: number): StudySummary {
  const days = manifest?.days ?? {};
  const today = studyDay(now);
  const keys = Object.keys(days).sort();
  const recorded = keys.filter((key) => key <= today);
  let reviews = 0;
  for (const key of keys) reviews += days[key]?.reviews ?? 0;
  return {
    streakDays: recorded.length,
    daysStudied: keys.length,
    totalReviews: reviews,
    lastStudyDay: keys.length ? keys[keys.length - 1] : null,
  };
}

/** Shard count the vault was written with (64 unless the app changes it). */
export function shardCount(manifest: SrsManifest | null): number {
  return typeof manifest?.shards === "number" && manifest.shards > 0 ? manifest.shards : 64;
}

/** Cards due for review now, over every shard. Reads one document per shard —
 *  callers should only invoke it on explicit request (`?due=true`). */
export async function countDue(
  manifest: SrsManifest | null,
  readShard: (index: number) => Promise<string | null>,
  now: number,
): Promise<number> {
  const count = shardCount(manifest);
  let due = 0;
  const shards = await Promise.all(Array.from({ length: count }, (_, i) => readShard(i)));
  for (const [i, raw] of shards.entries()) {
    const shard = parseShard(raw, i);
    if (!shard) continue;
    for (const card of Object.values(shard)) {
      if (card.orphanedAt) continue;
      const sched = card.sched;
      if (!sched || sched.state === 0) continue;
      if (sched.due <= now) due += 1;
    }
  }
  return due;
}

/** All stored cards from the shards `indices`, merged by id (duplicate shard reads collapse). */
export async function readCards(
  indices: number[],
  readShard: (index: number) => Promise<string | null>,
): Promise<Map<string, StoredCard>> {
  const out = new Map<string, StoredCard>();
  const unique = [...new Set(indices)];
  const raws = await Promise.all(unique.map((i) => readShard(i)));
  unique.forEach((i, at) => {
    const shard = parseShard(raws[at], i);
    if (!shard) return;
    for (const [id, card] of Object.entries(shard)) out.set(id, card);
  });
  return out;
}

function parseShard(raw: string | null, index: number): Record<string, StoredCard> | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { cards?: Record<string, StoredCard> };
    return parsed?.cards && typeof parsed.cards === "object" ? parsed.cards : null;
  } catch {
    return null; // A malformed shard should not break the whole context response.
  }
}

export { MANIFEST_FILE, shardFile };
