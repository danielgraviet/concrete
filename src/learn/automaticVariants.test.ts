import { describe, expect, it } from 'vitest';
import { automaticVariantIndex, readyForAutomaticVariant, updateVariantProgress } from './automaticVariants';
import { ReviewStateStore, type ReviewDataAdapter } from './ReviewStateStore';
import { Scheduler, newSched, State } from './scheduler';
import type { BasicCard, ReviewMetrics, StoredCard } from './types';

const T0 = new Date(2026, 0, 5, 12).getTime();
const DAY = 86400000;
const metrics: ReviewMetrics = { latencyMs: 2500, wallMs: 2500, wordCount: 10, correct: true };
const card: BasicCard = { id: 'memory', kind: 'basic', front: 'Why space reviews?', back: 'Delayed retrieval strengthens memory.', source: { path: 'memory.md', line: 0, origin: 'note' } };
function stable(): StoredCard {
  return { path: 'memory.md', kind: 'basic', fp: 'memory', sched: { ...newSched(T0), state: State.Review, reps: 5, stability: 5 } };
}
function adapter(): ReviewDataAdapter {
  const files = new Map<string, string>();
  return {
    read: async (name) => files.get(name) ?? null,
    write: async (name, content) => { files.set(name, content); },
    append: async (name, line) => { files.set(name, (files.get(name) ?? '') + line); },
  };
}

describe('automatic variation cadence', () => {
  it('requires successful reviews on two separate study days, even for established cards', () => {
    const progress = stable();
    expect(readyForAutomaticVariant(progress)).toBe(false);
    progress.variants = updateVariantProgress(undefined, 'good', T0, metrics);
    progress.variants = updateVariantProgress(progress.variants, 'easy', T0 + 10000, metrics);
    expect(progress.variants.successfulDays).toBe(1);
    expect(readyForAutomaticVariant(progress)).toBe(false);
    progress.variants = updateVariantProgress(progress.variants, 'good', T0 + DAY, metrics);
    expect(readyForAutomaticVariant(progress)).toBe(true);
  });

  it('uses the 4am study day boundary rather than midnight', () => {
    const before = new Date(2026, 0, 6, 1).getTime();
    let progress = updateVariantProgress(undefined, 'good', before, metrics);
    progress = updateVariantProgress(progress, 'good', before + 2 * 3600000, metrics);
    expect(progress.successfulDays).toBe(1);
    progress = updateVariantProgress(progress, 'good', before + 3 * 3600000, metrics);
    expect(progress.successfulDays).toBe(2);
  });

  it('varies one in three reviews regardless of how many alternatives are cached', () => {
    for (const count of [1, 2, 4]) {
      const progress = stable();
      const indices: number[] = [];
      for (let review = 0; review < 12; review++) {
        const index = automaticVariantIndex(progress, count);
        indices.push(index);
        progress.variants = updateVariantProgress(progress.variants, 'good', T0 + review * DAY, { ...metrics, variant: index > 0 });
      }
      expect(indices.map((index) => index > 0)).toEqual([false, false, true, false, false, true, false, false, true, false, false, true]);
      expect(indices.filter(Boolean)).toEqual(Array.from({ length: 4 }, (_, i) => i % count + 1));
    }
  });

  it.each(['hard', 'again'] as const)('returns to familiar wording after %s until recall recovers across days', (rating) => {
    const progress = stable();
    progress.variants = { successfulDays: 2, originalReviews: 2, shown: 1 };
    progress.variants = updateVariantProgress(progress.variants, rating, T0, metrics);
    // Hard can leave FSRS in Review; the progress guard still blocks variation.
    expect(automaticVariantIndex(progress, 3)).toBe(0);
    progress.variants = updateVariantProgress(progress.variants, 'good', T0 + 10000, metrics);
    progress.variants = updateVariantProgress(progress.variants, 'easy', T0 + 20000, metrics);
    expect(automaticVariantIndex(progress, 3)).toBe(0);
    progress.variants = updateVariantProgress(progress.variants, 'good', T0 + DAY, metrics);
    expect(automaticVariantIndex(progress, 3)).toBe(2);
  });

  it('does not count incorrect or assisted answers as readiness, even if rated good', () => {
    for (const input of [{ ...metrics, correct: false }, { ...metrics, peeked: true }]) {
      const progress = updateVariantProgress({ successfulDays: 2, originalReviews: 2, shown: 0 }, 'good', T0, input);
      expect(progress.successfulDays).toBe(0);
      expect(progress.originalReviews).toBe(0);
    }
  });

  it('keeps new, learning, relearning and fragile cards on the original', () => {
    expect(automaticVariantIndex(undefined, 3)).toBe(0);
    const progress = stable();
    progress.variants = { successfulDays: 2, originalReviews: 2, shown: 0 };
    for (const state of [State.New, State.Learning, State.Relearning]) {
      progress.sched!.state = state;
      expect(automaticVariantIndex(progress, 3)).toBe(0);
    }
    progress.sched!.state = State.Review;
    progress.sched!.stability = 1;
    expect(automaticVariantIndex(progress, 3)).toBe(0);
    progress.sched!.stability = 5;
    expect(automaticVariantIndex(progress, 0)).toBe(0);
  });
});

describe('variation progress storage and undo', () => {
  it('retains readiness and cadence across reload, and restores both when undoing a variant', async () => {
    const data = adapter();
    const store = new ReviewStateStore('/test', data);
    await store.load();
    const scheduler = new Scheduler();
    store.review(card, 'easy', T0, scheduler, metrics);
    store.review(card, 'good', T0 + DAY, scheduler, metrics);
    expect(automaticVariantIndex(store.get(card.id), 3)).toBe(1);
    const before = structuredClone(store.get(card.id)?.variants);
    store.flush();
    await store.whenSaved();
    const reloaded = new ReviewStateStore('/test', data);
    await reloaded.load();
    expect(reloaded.get(card.id)?.variants).toEqual(before);
    expect(automaticVariantIndex(reloaded.get(card.id), 3)).toBe(1);
    reloaded.review(card, 'good', T0 + 2 * DAY, scheduler, { ...metrics, variant: true });
    expect(automaticVariantIndex(reloaded.get(card.id), 3)).toBe(0);
    expect(reloaded.get(card.id)?.variants?.shown).toBe(1);
    reloaded.undo();
    expect(reloaded.get(card.id)?.variants).toEqual(before);
    expect(automaticVariantIndex(reloaded.get(card.id), 3)).toBe(1);
    reloaded.flush();
    await reloaded.whenSaved();
  });

  it('persists a hard-answer reset and undoes it with the review', async () => {
    const data = adapter();
    const store = new ReviewStateStore('/test', data);
    await store.load();
    const scheduler = new Scheduler();
    store.review(card, 'easy', T0, scheduler);
    store.review(card, 'good', T0 + DAY, scheduler);
    const before = structuredClone(store.get(card.id)?.variants);
    store.review(card, 'hard', T0 + 2 * DAY, scheduler, { ...metrics, variant: true });
    store.flush();
    await store.whenSaved();
    const reloaded = new ReviewStateStore('/test', data);
    await reloaded.load();
    expect(readyForAutomaticVariant(reloaded.get(card.id))).toBe(false);
    store.undo();
    expect(store.get(card.id)?.variants).toEqual(before);
    store.flush();
    await store.whenSaved();
  });
});
