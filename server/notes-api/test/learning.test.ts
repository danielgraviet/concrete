import { describe, expect, it } from "vitest";
import { cardsFromNote, draftsFromLinkedCards, withIds } from "../../../src/learn/buildCards";
import { CARDS_MANIFEST_FILE, cardsShardFile } from "../../../src/learn/cardShards";
import type { LinkedCard } from "../../../src/learn/LinkedCards";
import { shardOf } from "../../../src/learn/srsShards";
import { studyDay } from "../../../src/learn/studyDay";
import { findKnowledgeGaps, getLearningBrief, renderBriefMarkdown } from "../src/learning";
import { appendSignal } from "../src/signals";
import { MANIFEST_FILE, shardFile } from "../src/study";
import { FakeVaultRepo } from "./helpers";

describe("learning brief & knowledge gap engine", () => {
  it("detects revisit (note + linked cards), bridge (broken links + signals), verify, frontier, and strong areas", async () => {
    const repo = new FakeVaultRepo();
    let now = Date.parse("2026-12-18T12:00:00.000Z");
    const day = 86_400_000;

    // Note 1: has a fragile note-native card (high lapses) + broken [[wikilink]]
    const bayesBody = "# Bayes\n\nSee [[Conjugate Priors]] and [[Probability]].\n\nWhat is posterior? :: Proportional to likelihood times prior.\n";
    await repo.createNote("Stats/Bayes.md", bayesBody);

    // Note 2: strong area (high reps, 0 lapses, high stability)
    const probBody = "# Probability\n\nBasics of [[Bayes]].\n\nSum rule? :: P(A) = sum_B P(A,B).\n";
    await repo.createNote("Stats/Probability.md", probBody);

    // Note 3: linked card attached here is fragile (relearning)
    await repo.createNote("Systems/Raft.md", "# Raft\n\nConsensus algorithm.\n");

    // Note 4: substantive uncarded + orphan note (>40 words, no links, no cards)
    const longText = "# TCP Congestion\n\n" + "Cubic congestion control adjusts the window size using a cubic function of elapsed time since the last loss event. ".repeat(6);
    await repo.createNote("Networks/TCP Congestion.md", longText);

    // Persist linked card for Raft in `.vault/cards-v2-*`
    const linked: LinkedCard = {
      uid: "lnk-raft-1",
      path: "Systems/Raft.md",
      created: now - 5 * day,
      kind: "basic",
      front: "What guarantees log matching?",
      back: "Leader completeness + inductive append entries check.",
    };
    await repo.writeData(CARDS_MANIFEST_FILE, JSON.stringify({ version: 2, shards: 1 }));
    await repo.writeData(cardsShardFile(0), JSON.stringify({ version: 2, shard: 0, cards: [{ seq: 0, card: linked }] }));

    // Seed SRS state for all three cards
    const bayesCard = cardsFromNote("Stats/Bayes.md", bayesBody)[0];
    const probCard = cardsFromNote("Stats/Probability.md", probBody)[0];
    const raftCard = withIds(draftsFromLinkedCards([linked]))[0];

    await repo.writeData(MANIFEST_FILE, JSON.stringify({
      version: 2,
      shards: 2,
      days: { [studyDay(now)]: { reviews: 12 } },
      quizzes: {},
    }));
    const shards: Record<number, Record<string, unknown>> = { 0: {}, 1: {} };
    shards[shardOf(bayesCard.id, 2)][bayesCard.id] = {
      path: "Stats/Bayes.md",
      kind: "basic",
      fp: "b|bayes",
      sched: { due: now - 5 * day, stability: 1.2, difficulty: 8, elapsed_days: 5, scheduled_days: 2, learning_steps: 0, reps: 6, lapses: 3, state: 2 },
    };
    shards[shardOf(probCard.id, 2)][probCard.id] = {
      path: "Stats/Probability.md",
      kind: "basic",
      fp: "b|prob",
      sched: { due: now + 20 * day, stability: 30, difficulty: 3, elapsed_days: 5, scheduled_days: 25, learning_steps: 0, reps: 8, lapses: 0, state: 2 },
    };
    shards[shardOf(raftCard.id, 2)][raftCard.id] = {
      path: "Systems/Raft.md",
      kind: "basic",
      fp: "b|raft",
      sched: { due: now - 1000, stability: 0.8, difficulty: 7, elapsed_days: 1, scheduled_days: 1, learning_steps: 1, reps: 3, lapses: 2, state: 3 },
    };
    await repo.writeData(shardFile(0), JSON.stringify({ version: 2, shard: 0, cards: shards[0] }));
    await repo.writeData(shardFile(1), JSON.stringify({ version: 2, shard: 1, cards: shards[1] }));

    // Log cross-agent signals
    const sigDeps = {
      readData: (k: string) => repo.readData(k),
      writeData: (k: string, t: string) => repo.writeData(k, t),
      now: () => now,
    };
    await appendSignal(sigDeps, { topic: "Postgres MVCC", kind: "confusion", summary: "Struggled in PR review", source: "codex", severity: 3 });
    await appendSignal(sigDeps, { topic: "WASM SIMD", kind: "work_context", summary: "Came up in build perf RFC", source: "work" });

    const learningDeps = {
      listTree: () => repo.listTree(),
      readAllNotes: () => repo.readAllNotes(),
      readData: (k: string) => repo.readData(k),
      writeData: (k: string, t: string) => repo.writeData(k, t),
      now: () => now,
    };

    const brief1 = await getLearningBrief(learningDeps);
    expect(brief1.cached).toBe(false);
    expect(brief1.stats.notes).toBe(4);
    expect(brief1.stats.linkedCards).toBe(1);
    expect(brief1.stats.totalCards).toBe(3);
    expect(brief1.stats.fragileCards).toBe(2);
    expect(brief1.stats.unresolvedLinks).toBe(1);
    expect(brief1.stats.uncardedNotes).toBe(1);
    expect(brief1.stats.orphanNotes).toBe(2); // Raft and TCP Congestion both have 0 resolved links
    expect(brief1.stats.activeSignals).toBe(2);

    expect(brief1.revisit.map((g) => g.topic).sort()).toEqual(["Bayes", "Raft"]);
    expect(brief1.bridge.map((g) => g.topic)).toContain("Conjugate Priors");
    expect(brief1.bridge.map((g) => g.topic)).toContain("Postgres MVCC");
    expect(brief1.verify.map((g) => g.topic)).toEqual(["TCP Congestion"]);
    expect(brief1.frontier.map((g) => g.topic)).toContain("TCP Congestion");
    expect(brief1.frontier.map((g) => g.topic)).toContain("WASM SIMD");
    expect(brief1.strongAreas.map((a) => a.topic)).toEqual(["Probability"]);

    // Second call hits the materialized cache
    const brief2 = await getLearningBrief(learningDeps);
    expect(brief2.cached).toBe(true);

    // Mastered signal invalidates cache and clears Postgres MVCC from bridge gaps
    now += 1000;
    await appendSignal(sigDeps, { topic: "Postgres MVCC", kind: "mastered", summary: "Built demo & passed quiz", source: "claude" });
    const bridgeAfter = await findKnowledgeGaps(learningDeps, { category: "bridge" });
    expect(bridgeAfter.cached).toBe(false);
    expect(bridgeAfter.gaps.map((g) => g.topic)).not.toContain("Postgres MVCC");

    // Markdown renderer includes all core sections
    const md = renderBriefMarkdown(brief1);
    expect(md).toContain("# Concrete Learning Brief");
    expect(md).toContain("## Revisit Now");
    expect(md).toContain("## Bridge the Gap");
    expect(md).toContain("## Strong Areas");
    expect(md).toContain("Conjugate Priors");
  });
});
