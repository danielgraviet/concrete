import { describe, expect, it } from "vitest";
import {
  countDue,
  parseManifest,
  readCards,
  shardCount,
  shardFile,
  summarizeStudy,
} from "../src/study";
import { studyDay } from "../../../src/learn/studyDay";
import type { StoredCard } from "../../../src/learn/types";

const NOW = new Date(2026, 11, 12, 12, 0, 0).getTime(); // 2026-12-12 local

describe("manifest parsing", () => {
  it("parses the app's v2 manifest", () => {
    const manifest = parseManifest(
      JSON.stringify({ version: 2, shards: 64, days: { "2026-12-10": { reviews: 4, again: 1 } }, quizzes: { "Quiz X.md": { enabled: true } } }),
    );
    expect(manifest?.shards).toBe(64);
    expect(manifest?.quizzes?.["Quiz X.md"]?.enabled).toBe(true);
  });

  it("tolerates null and malformed input", () => {
    expect(parseManifest(null)).toBeNull();
    expect(parseManifest("not json")).toBeNull();
  });

  it("defaults the shard count to 64", () => {
    expect(shardCount(null)).toBe(64);
    expect(shardCount({ shards: 32 })).toBe(32);
  });
});

describe("summarizeStudy", () => {
  it("counts lenient streak, total days, reviews, and the last study day", () => {
    const today = studyDay(NOW);
    const yesterday = studyDay(NOW - 24 * 3600_000);
    const future = "2999-01-01";
    const summary = summarizeStudy(
      {
        days: {
          [today]: { reviews: 3 },
          [yesterday]: { reviews: 2 },
          [future]: { reviews: 9 },
          "2026-11-01": { reviews: 1 },
        },
      },
      NOW,
    );
    expect(summary.streakDays).toBe(3); // lenient: gaps don't reset, future days excluded
    expect(summary.daysStudied).toBe(4);
    expect(summary.totalReviews).toBe(15);
    expect(summary.lastStudyDay).toBe(future);
  });

  it("handles a fresh vault", () => {
    expect(summarizeStudy(null, NOW)).toEqual({
      streakDays: 0,
      daysStudied: 0,
      totalReviews: 0,
      lastStudyDay: null,
    });
  });
});

describe("countDue / readCards", () => {
  const due: StoredCard = {
    path: "A.md",
    kind: "basic",
    fp: "b|x",
    sched: { due: NOW - 1000, stability: 1, difficulty: 5, elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 2, lapses: 0, state: 2 },
  };
  const upcoming: StoredCard = {
    path: "A.md",
    kind: "basic",
    fp: "b|y",
    sched: { due: NOW + 86_400_000, stability: 1, difficulty: 5, elapsed_days: 0, scheduled_days: 1, learning_steps: 0, reps: 1, lapses: 0, state: 2 },
  };
  const fresh: StoredCard = { path: "A.md", kind: "basic", fp: "b|z" };
  const orphaned: StoredCard = { path: "A.md", kind: "basic", fp: "b|o", orphanedAt: NOW, sched: due.sched };

  const shards: Record<number, Record<string, StoredCard>> = {
    0: { d1: due },
    1: { u1: upcoming, f1: fresh },
    2: { o1: orphaned },
  };
  const readShard = async (index: number) =>
    shards[index] ? JSON.stringify({ version: 2, shard: index, cards: shards[index] }) : null;

  it("counts only stored, non-new, non-orphaned cards that are due", async () => {
    await expect(countDue({ shards: 3 }, readShard, NOW)).resolves.toBe(1);
  });

  it("reads and merges cards from the requested shards", async () => {
    const cards = await readCards([0, 1, 1, 2], readShard);
    expect([...cards.keys()].sort()).toEqual(["d1", "f1", "o1", "u1"]);
    expect(cards.get("d1")?.sched?.state).toBe(2);
  });

  it("skips missing or malformed shards", async () => {
    const cards = await readCards([5, 6], async (index) => {
      if (index === 5) return "not json";
      return null;
    });
    expect(cards.size).toBe(0);
  });

  it("names shards like the app does", () => {
    expect(shardFile(0)).toBe(".vault/srs-v2-shard-00.json");
    expect(shardFile(63)).toBe(".vault/srs-v2-shard-63.json");
  });
});
