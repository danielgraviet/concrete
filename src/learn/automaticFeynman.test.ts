import { describe, expect, it } from 'vitest';
import {
  decideAutomaticFeynman,
  isCadenceDue,
  nextCadenceCount,
  shouldAutoFeynman,
} from './automaticFeynman';
import { expectedLatencyMs } from './autoRate';
import { ReviewStateStore, type ReviewDataAdapter } from './ReviewStateStore';
import { newSched, Scheduler, State } from './scheduler';
import { studyDay } from './studyDay';
import type { BasicCard, SchedState, StoredCard } from './types';

const T0 = new Date(2026, 0, 5, 12).getTime();
const DAY = 86_400_000;

const conceptCard: BasicCard = {
  id: 'why',
  kind: 'basic',
  front: 'Why does spaced repetition work?',
  back: 'Delayed retrieval strengthens memory.',
  source: { path: 'memory.md', line: 0, origin: 'note' },
};

const factCard: BasicCard = {
  id: 'fact',
  kind: 'basic',
  front: 'What is the capital of France?',
  back: 'Paris',
  source: { path: 'geo.md', line: 0, origin: 'note' },
};

function progress(
  schedOverrides: Partial<SchedState> = {},
  storedOverrides: Partial<StoredCard> = {},
): StoredCard {
  return {
    path: conceptCard.source.path,
    kind: conceptCard.kind,
    fp: conceptCard.id,
    sched: {
      ...newSched(T0),
      state: State.Review,
      reps: 4,
      stability: 5,
      difficulty: 5,
      lapses: 0,
      ...schedOverrides,
    },
    ...storedOverrides,
  };
}

function adapter(): ReviewDataAdapter {
  const files = new Map<string, string>();
  return {
    read: async (name) => files.get(name) ?? null,
    write: async (name, content) => { files.set(name, content); },
    append: async (name, line) => { files.set(name, (files.get(name) ?? '') + line); },
  };
}

describe('automatic Feynman trigger', () => {
  it('stays off for new and learning cards', () => {
    expect(shouldAutoFeynman({ card: conceptCard, now: T0 })).toBe(false);
    expect(shouldAutoFeynman({ card: conceptCard, progress: progress({ state: State.New, reps: 0 }), now: T0 })).toBe(false);
    expect(shouldAutoFeynman({ card: conceptCard, progress: progress({ state: State.Learning, reps: 3 }), now: T0 })).toBe(false);
  });

  it('turns on after a relapse into relearning', () => {
    const decision = decideAutomaticFeynman({
      card: factCard,
      progress: progress({ state: State.Relearning, lapses: 1, reps: 5 }),
      now: T0,
    });
    expect(decision.enabled).toBe(true);
    expect(decision.reasons).toContain('relearning');
    expect(decision.reasons).toContain('lapsed');
  });

  it('does not fire for an ordinary established card', () => {
    expect(shouldAutoFeynman({ card: conceptCard, progress: progress(), now: T0 })).toBe(false);
  });

  it('combines difficulty, fragility and manual overrides', () => {
    const decision = decideAutomaticFeynman({
      card: factCard,
      progress: progress(
        { stability: 2, difficulty: 7, reps: 3 },
        { stats: { lastLatencyMs: 1200, emaLatencyMs: 1200, timedReviews: 3, overrides: 1 } },
      ),
      now: T0,
    });
    expect(decision.enabled).toBe(true);
    expect(decision.reasons).toEqual(expect.arrayContaining(['hard', 'fragile', 'overridden_rating']));
  });

  it('uses prior attempt accuracy and slow recall', () => {
    const slow = Math.round(expectedLatencyMs(factCard) * 2);
    const decision = decideAutomaticFeynman({
      card: factCard,
      progress: progress(
        {},
        { stats: { lastLatencyMs: slow, emaLatencyMs: slow, timedReviews: 4, attempts: 4, correct: 2 } },
      ),
      now: T0,
    });
    expect(decision.enabled).toBe(true);
    expect(decision.reasons).toContain('low_accuracy');
    expect(decision.reasons).toContain('slow_recall');
  });

  it('lets recent vault-wide struggle tip a borderline card', () => {
    const slow = Math.round(expectedLatencyMs(conceptCard) * 2);
    const base = progress(
      { reps: 3 },
      { stats: { lastLatencyMs: slow, emaLatencyMs: slow, timedReviews: 3 } },
    );
    expect(shouldAutoFeynman({ card: conceptCard, progress: base, now: T0 })).toBe(false);
    const decision = decideAutomaticFeynman({
      card: conceptCard,
      progress: base,
      now: T0,
      history: { reviews: 12, again: 5 },
    });
    expect(decision.enabled).toBe(true);
    expect(decision.reasons).toContain('recent_struggle');
  });

  it('stays off for mastered cards even when they have older lapses', () => {
    const decision = decideAutomaticFeynman({
      card: conceptCard,
      progress: progress(
        { lapses: 2, difficulty: 8 },
        {
          stats: { lastLatencyMs: 1000, emaLatencyMs: 1000, timedReviews: 6, attempts: 6, correct: 6 },
          variants: { successfulDays: 2, originalReviews: 2, shown: 0 },
        },
      ),
      now: T0,
    });
    expect(decision.enabled).toBe(false);
    expect(decision.reasons).toEqual(['mastered']);
  });

  it('does not repeat on the same study day after a successful review', () => {
    const cardProgress = progress(
      { state: State.Relearning, lapses: 1 },
      { variants: { successfulDays: 1, lastSuccessDay: studyDay(T0), originalReviews: 1, shown: 0 } },
    );
    expect(decideAutomaticFeynman({ card: conceptCard, progress: cardProgress, now: T0 }).enabled).toBe(false);
    cardProgress.variants!.lastSuccessDay = studyDay(T0 - DAY);
    expect(decideAutomaticFeynman({ card: conceptCard, progress: cardProgress, now: T0 }).enabled).toBe(true);
  });
});

describe('session cadence minimum', () => {
  it('forces one Feynman prompt in every three eligible cards', () => {
    let sinceLast = 0;
    const forced: boolean[] = [];
    for (let i = 0; i < 6; i += 1) {
      const due = isCadenceDue(sinceLast);
      forced.push(due);
      sinceLast = nextCadenceCount(sinceLast, due);
    }
    expect(forced).toEqual([false, false, true, false, false, true]);
    expect(nextCadenceCount(2, true)).toBe(0);
  });

  it('lets cadence override new, learning, mastered and same-day guards', () => {
    const cases = [
      { card: conceptCard, progress: undefined },
      { card: conceptCard, progress: progress({ state: State.New, reps: 0 }) },
      { card: conceptCard, progress: progress({ state: State.Learning, reps: 3 }) },
      {
        card: conceptCard,
        progress: progress(
          {},
          {
            stats: { lastLatencyMs: 1000, emaLatencyMs: 1000, timedReviews: 6, attempts: 6, correct: 6 },
            variants: { successfulDays: 2, originalReviews: 2, shown: 0 },
          },
        ),
      },
      {
        card: conceptCard,
        progress: progress(
          { state: State.Relearning, lapses: 1 },
          { variants: { successfulDays: 1, lastSuccessDay: studyDay(T0), originalReviews: 1, shown: 0 } },
        ),
      },
    ];
    for (const input of cases) {
      const decision = decideAutomaticFeynman({ ...input, now: T0, cadenceDue: true });
      expect(decision.enabled).toBe(true);
      expect(decision.reasons).toContain('cadence');
    }
  });
});

describe('recent review history', () => {
  it('aggregates reviews and misses over the requested study days', async () => {
    const store = new ReviewStateStore('/test', adapter());
    await store.load();
    const scheduler = new Scheduler();
    store.review(conceptCard, 'again', T0 - 2 * DAY, scheduler);
    store.review(conceptCard, 'good', T0 - DAY, scheduler);
    store.review(conceptCard, 'good', T0, scheduler);
    expect(store.recentHistory(T0, 3)).toEqual({ reviews: 3, again: 1 });
    expect(store.recentHistory(T0, 1)).toEqual({ reviews: 1, again: 0 });
  });
});
