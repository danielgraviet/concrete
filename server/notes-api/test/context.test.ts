import { describe, expect, it } from "vitest";
import { buildNoteContext } from "../src/context";
import { MANIFEST_FILE, shardFile } from "../src/study";
import { cardsFromNote, cardsFromQuiz } from "../../../src/learn/buildCards";
import { shardOf } from "../../../src/learn/srsShards";
import type { StoredCard, SchedState } from "../../../src/learn/types";
import { FakeVaultRepo } from "./helpers";

const NOW = new Date(2026, 11, 12, 12, 0, 0).getTime();

const BAYES_BODY = "The {{Bayes theorem}} updates beliefs with evidence.\n";
const QUIZ_BODY = [
  "---",
  "type: quiz",
  "source: Stats/Bayes.md",
  'rubric: "Name the updating rule"',
  "---",
  "",
  "# Quiz Bayes",
  "",
  "## Q1 · mcq",
  "",
  "Which rule updates beliefs?",
  "",
  "- [ ] Newton's law",
  "- [x] Bayes theorem",
  "",
  "## Q2 · cloze",
  "",
  "The {{posterior}} follows the likelihood.",
  "",
  "## Q3 · open",
  "",
  "Explain updating in one line.",
  "",
  "### Answer",
  "",
  "Posterior ∝ likelihood × prior.",
  "",
].join("\n");

function makeDeps() {
  const repo = new FakeVaultRepo();
  repo.noteList.push(
    {
      id: "n1",
      path: "Welcome.md",
      body:
        "---\ntitle: Welcome to Concrete\n---\n\n# Welcome to Concrete\n\nLink to [[Ideas]] and [[Missing]].\n\nWhat does Concrete store notes as? :: Plain Markdown.\n",
      updatedAt: "2026-12-10T00:00:00.000Z",
    },
    { id: "n2", path: "Ideas.md", body: "Ideas here.\n\nBack to [[Welcome]].\n", updatedAt: "2026-12-10T00:00:00.000Z" },
    { id: "n3", path: "Stats/Bayes.md", body: BAYES_BODY, updatedAt: "2026-12-10T00:00:00.000Z" },
    { id: "n4", path: "Quiz Bayes.md", body: QUIZ_BODY, updatedAt: "2026-12-11T00:00:00.000Z" },
  );

  const manifest = {
    version: 2,
    shards: 64,
    days: { "2026-12-10": { newSeen: 1, reviews: 5, again: 1 } },
    quizzes: { "Quiz Bayes.md": { enabled: true } },
  };
  repo.dataFiles.set(MANIFEST_FILE, { head: JSON.stringify(manifest), parts: [] });

  // Seed stored review state under the REAL ids the app's parsers produce,
  // in the REAL shards, so the join in buildNoteContext is exercised exactly.
  const shards = new Map<number, Record<string, StoredCard>>();
  const sched = (due: number, state = 2): SchedState => ({
    due,
    stability: 3.2,
    difficulty: 5.1,
    elapsed_days: 0,
    scheduled_days: 1,
    learning_steps: 0,
    reps: 4,
    lapses: 1,
    state,
  });
  const put = (id: string, card: StoredCard) => {
    const index = shardOf(id);
    const bucket = shards.get(index) ?? {};
    bucket[id] = card;
    shards.set(index, bucket);
  };

  const welcomeCard = cardsFromNote("Welcome.md", repo.noteList[0].body)[0];
  put(welcomeCard.id, { path: "Welcome.md", kind: "basic", fp: "b|x", sched: sched(NOW - 3_600_000) });

  const bayesCard = cardsFromNote("Stats/Bayes.md", BAYES_BODY)[0];
  put(bayesCard.id, { path: "Stats/Bayes.md", kind: "cloze", fp: "c|1|x", sched: sched(NOW + 86_400_000) });

  const quizCards = cardsFromQuiz("Quiz Bayes.md", QUIZ_BODY);
  expect(quizCards).toHaveLength(3);
  put(quizCards[0].id, { path: "Quiz Bayes.md", kind: "mcq", fp: "m|x", enrolled: true, sched: sched(NOW - 1_000) });
  put(quizCards[1].id, { path: "Quiz Bayes.md", kind: "cloze", fp: "c|1|y" }); // fresh, no sched

  for (const [index, cards] of shards) {
    repo.dataFiles.set(shardFile(index), { head: JSON.stringify({ version: 2, shard: index, cards }), parts: [] });
  }

  const deps = {
    readAllNotes: () => repo.readAllNotes(),
    readData: (key: string) => repo.readData(key),
    now: () => NOW,
  };
  return { deps, repo };
}

describe("buildNoteContext", () => {
  it("assembles frontmatter, headings, links, backlinks and review state", async () => {
    const { deps } = makeDeps();
    const context = await buildNoteContext(deps, "Welcome.md");
    expect(context).not.toBeNull();

    expect(context!.title).toBe("Welcome to Concrete");
    expect(context!.frontmatter).toEqual({ title: "Welcome to Concrete" });
    // Line numbers refer to the raw stored markdown (frontmatter included).
    expect(context!.headings).toEqual([{ level: 1, text: "Welcome to Concrete", line: 4 }]);

    expect(context!.outgoingLinks).toEqual([
      { target: "Ideas", alias: null, resolvedPath: "Ideas.md" },
      { target: "Missing", alias: null, resolvedPath: null },
    ]);

    expect(context!.backlinks).toEqual([
      {
        path: "Ideas.md",
        line: 2,
        snippet: "Back to [[Welcome]].",
      },
    ]);

    expect(context!.cards.cardCount).toBe(1);
    expect(context!.cards.inReview).toBe(1);
    expect(context!.cards.due).toBe(1);
    expect(context!.cards.newCards).toBe(0);
    const card = context!.cards.cards[0];
    expect(card.preview).toBe("What does Concrete store notes as?");
    expect(card.inReview).toBe(true);
    expect(card.reps).toBe(4);
    expect(card.lapses).toBe(1);
    expect(card.dueIso).not.toBeNull();
    expect(new Date(card.dueIso!).getTime()).toBeLessThanOrEqual(NOW);

    expect(context!.quiz).toBeNull();
    expect(context!.relatedQuizzes).toEqual([]);
  });

  it("joins cloze cards and finds quizzes generated from a note", async () => {
    const { deps } = makeDeps();
    const context = await buildNoteContext(deps, "Stats/Bayes.md");
    expect(context).not.toBeNull();

    expect(context!.cards.cardCount).toBe(1);
    expect(context!.cards.inReview).toBe(1);
    expect(context!.cards.due).toBe(0);
    expect(context!.cards.nextDueIso).not.toBeNull();
    expect(context!.cards.cards[0].kind).toBe("cloze");
    expect(context!.cards.cards[0].preview).toContain("Bayes theorem");

    expect(context!.relatedQuizzes).toEqual([{ path: "Quiz Bayes.md", enabled: true }]);
  });

  it("summarizes quiz notes and applies the quiz-enabled activity rule", async () => {
    const { deps } = makeDeps();
    const context = await buildNoteContext(deps, "Quiz Bayes.md");
    expect(context).not.toBeNull();

    expect(context!.quiz).toMatchObject({
      questionCount: 3,
      types: { mcq: 1, cloze: 1, open: 1 },
      rubric: "Name the updating rule",
      source: "Stats/Bayes.md",
      enabled: true,
      parseError: false,
    });

    // All three questions are cards; the quiz is enabled so every one is active.
    expect(context!.cards.cardCount).toBe(3);
    expect(context!.cards.inReview).toBe(1); // only the seeded mcq has sched state !== 0
    expect(context!.cards.due).toBe(1);
    const freshCloze = context!.cards.cards.find((c) => c.kind === "cloze");
    expect(freshCloze?.inReview).toBe(false);
    expect(freshCloze?.dueIso).toBeNull();
    expect(freshCloze?.active).toBe(true);
  });

  it("falls back to +.md and case-insensitive full-path matching", async () => {
    const { deps } = makeDeps();
    expect((await buildNoteContext(deps, "stats/bayes"))?.path).toBe("Stats/Bayes.md");
    expect((await buildNoteContext(deps, "stats/bayes.md"))?.path).toBe("Stats/Bayes.md");
    // A bare basename is ambiguous (several notes could share it): not resolved.
    expect(await buildNoteContext(deps, "Bayes")).toBeNull();
  });

  it("returns null for a missing note", async () => {
    const { deps } = makeDeps();
    expect(await buildNoteContext(deps, "Nope.md")).toBeNull();
    expect(await buildNoteContext(deps, "Nope")).toBeNull();
  });
});
