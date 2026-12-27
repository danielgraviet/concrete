import { describe, expect, it } from 'vitest';
import { cardsFromNote } from './buildCards';
import { planMigrations } from './reconcile';
import { declusterBySource, queueCounts, ReviewSession, siblingKey } from './ReviewSession';
import { ReviewStateStore } from './ReviewStateStore';
import { Scheduler, State } from './scheduler';
import type { ReviewSettings } from './types';

const settings: ReviewSettings = { retention: 0.9, newPerDay: 20, maxReviewsPerDay: 200, typeCloze: false, oneClickReview: true, feynmanMode: 'on_demand', dynamicVariants: 'rotate' };
const MIN = 60_000;
const DAY = 86_400_000;
// Midday, so the 4am rollover never lands inside a test.
const T0 = new Date(2026, 0, 5, 12).getTime();

function freshStore(): ReviewStateStore {
  return new ReviewStateStore('');
}

describe('Scheduler (FSRS)', () => {
  it('uses 1m/10m learning steps for a new card, then graduates', () => {
    const s = new Scheduler(0.9);
    const again = s.next(undefined, 'again', T0);
    expect(again.state).toBe(State.Learning);
    expect(again.due - T0).toBe(1 * MIN);
    const good = s.next(undefined, 'good', T0);
    expect(good.due - T0).toBe(10 * MIN);
    const graduated = s.next(good, 'good', good.due);
    expect(graduated.state).toBe(State.Review);
    expect(graduated.due - good.due).toBeGreaterThanOrEqual(DAY);
  });

  it('previews increasing intervals for again < hard < good < easy', () => {
    const s = new Scheduler(0.9);
    const p = s.preview(undefined, T0);
    expect(p.again).toBeLessThan(p.hard);
    expect(p.hard).toBeLessThanOrEqual(p.good);
    expect(p.good).toBeLessThan(p.easy);
  });
});

describe('ReviewSession', () => {
  it('re-shows a missed new card once its learning step is due', () => {
    const store = freshStore();
    const cards = cardsFromNote('n.md', 'A :: 1\nB :: 2');
    const session = new ReviewSession(cards, store, new Scheduler(), settings, T0);
    expect(session.counts()).toEqual({ newCount: 2, learning: 0, review: 0 });

    const first = session.current(T0)!;
    session.rate(first, 'again', T0);
    const second = session.current(T0)!;
    expect(second.id).not.toBe(first.id);
    session.rate(second, 'easy', T0);

    // Only the missed card is left; it may be learned ahead within 20 minutes.
    expect(session.current(T0 + 30_000)?.id).toBe(first.id);
    session.rate(first, 'good', T0 + MIN);
    session.rate(first, 'good', T0 + 11 * MIN);
    expect(session.current(T0 + 12 * MIN)).toBeNull();
    expect(store.today(T0)).toMatchObject({ newSeen: 2, again: 1 });
  });

  it('respects the daily new-card limit and undo restores state', () => {
    const store = freshStore();
    const cards = cardsFromNote('n.md', 'A :: 1\nB :: 2\nC :: 3');
    const session = new ReviewSession(cards, store, new Scheduler(), { ...settings, newPerDay: 2 }, T0);
    expect(session.counts().newCount).toBe(2);
    const card = session.current(T0)!;
    session.rate(card, 'easy', T0);
    expect(store.get(card.id)?.sched).toBeDefined();
    session.undo();
    expect(store.get(card.id)).toBeUndefined();
    expect(session.current(T0)?.id).toBe(card.id);
  });

  it('shares the daily budget across overdue learning and regular reviews', () => {
    const store = freshStore();
    const scheduler = new Scheduler();
    const cards = cardsFromNote('n.md', Array.from({ length: 145 }, (_, i) => `Question ${i} :: Answer`).join('\n'));
    const limited = { ...settings, maxReviewsPerDay: 50 };
    for (const card of cards.slice(0, 120)) store.review(card, 'again', T0 - DAY, scheduler);
    store.review(cards[120], 'easy', T0 - 30 * DAY, scheduler);

    expect(queueCounts(cards, store, limited, T0)).toEqual({ newCount: 20, learning: 50, review: 0 });
    const session = new ReviewSession(cards, store, scheduler, limited, T0);
    expect(session.counts()).toEqual(queueCounts(cards, store, limited, T0));

    for (let i = 0; i < 40; i += 1) session.rate(session.current(T0)!, 'easy', T0);
    expect(session.counts().learning).toBe(10);
    for (let i = 0; i < 10; i += 1) session.rate(session.current(T0)!, 'easy', T0);
    expect(session.counts()).toEqual({ newCount: 20, learning: 0, review: 0 });
    expect(session.queueOf(session.current(T0)!.id)).toBe('new');
    expect(session.nextLearningDue()).toBeNull();
    expect(store.get(cards[50].id)?.sched?.due).toBeLessThan(T0);
    expect(queueCounts(cards, store, limited, T0 + DAY).learning).toBe(50);
  });

  it('keeps quiz questions out of review until enrolled', () => {
    const store = freshStore();
    const [card] = cardsFromNote('n.md', 'Q :: A');
    const quizCard = { ...card, id: 'quiz1', source: { ...card.source, origin: 'quiz' as const } };
    expect(new ReviewSession([quizCard], store, new Scheduler(), settings, T0).counts().newCount).toBe(0);
    store.enroll([quizCard], T0);
    expect(new ReviewSession([quizCard], store, new Scheduler(), settings, T0).counts().newCount).toBe(1);
  });
});

describe('reconcile', () => {
  it('moves history to an edited card in the same note, not to unrelated cards', () => {
    const store = freshStore();
    const [before] = cardsFromNote('n.md', 'What does TCP guarantee? :: Ordered delivery');
    store.review(before, 'good', T0, new Scheduler());
    const after = cardsFromNote('n.md', 'What does TCP guarantee to apps? :: Ordered delivery\nCompletely different :: x');
    expect(planMigrations(after, { [before.id]: store.get(before.id)! })).toEqual([{ from: before.id, to: after[0].id }]);
    store.reconcile(after, T0);
    expect(store.get(after[0].id)?.sched).toBeDefined();
    expect(store.get(before.id)).toBeUndefined();
  });

  it('follows a card into a renamed note only when the text is unchanged', () => {
    const store = freshStore();
    const [before] = cardsFromNote('old.md', 'Some question here :: A');
    store.review(before, 'good', T0, new Scheduler());
    // Same text → same id, so history simply follows; the stored path updates.
    const moved = cardsFromNote('new.md', 'Some question here :: A');
    store.reconcile(moved, T0);
    expect(store.get(moved[0].id)?.path).toBe('new.md');
  });
});

describe('sibling burying', () => {
  it('buries the reverse of a paired ::: card until the next study day', () => {
    const store = freshStore();
    const cards = cardsFromNote('bio.md', 'Mitochondria ::: Powerhouse of the cell');
    expect(cards).toHaveLength(2);
    expect(siblingKey(cards[0])).toBe(siblingKey(cards[1]));

    const counts = queueCounts(cards, store, settings, T0);
    expect(counts).toEqual({ newCount: 1, learning: 0, review: 0 });

    const session = new ReviewSession(cards, store, new Scheduler(), settings, T0);
    expect(session.buriedCount).toBe(1);
    const first = session.current(T0)!;
    // Rating Good moves the card itself into learning (10m step); its reverse stays buried.
    session.rate(first, 'good', T0);
    expect(session.current(T0)?.id).toBe(first.id);
    // Graduating the card finishes the session today — the reverse sibling does not appear.
    session.rate(first, 'good', T0 + 10 * MIN);
    expect(session.current(T0 + 10 * MIN)).toBeNull();

    // Reopening a session later the same day keeps the reverse sibling buried.
    const sameDay = new ReviewSession(cards, store, new Scheduler(), settings, T0 + 30 * MIN);
    expect(sameDay.current(T0 + 30 * MIN)).toBeNull();

    // Next study day (after 4am rollover): the reverse card is unburied and due.
    const nextDay = T0 + DAY;
    const tomorrow = new ReviewSession(cards, store, new Scheduler(), settings, nextDay);
    expect(tomorrow.current(nextDay)?.id).toBe(cards.find((c) => c.id !== first.id)?.id);
  });

  it('keeps the winning card active in learning after rating Again while burying its sibling', () => {
    const store = freshStore();
    const cards = cardsFromNote('bio.md', 'The {{1::mitochondria}} makes {{2::ATP}} and {{3::NADH}}.');
    expect(cards).toHaveLength(3);

    const session = new ReviewSession(cards, store, new Scheduler(), settings, T0);
    const first = session.current(T0)!;
    session.rate(first, 'again', T0);

    // Reopening 2 minutes later: the missed card must stay active, its 2 siblings stay buried.
    const reopened = new ReviewSession(cards, store, new Scheduler(), settings, T0 + 2 * MIN);
    expect(reopened.counts(T0 + 2 * MIN)).toEqual({ newCount: 0, learning: 1, review: 0 });
    expect(reopened.current(T0 + 2 * MIN)?.id).toBe(first.id);
    expect(reopened.buriedCount).toBe(2);
  });

  it('buries linked card siblings sharing the same uid', () => {
    const store = freshStore();
    const [a] = cardsFromNote('bio.md', 'Front :: Back');
    const c1 = { ...a, id: 'l1', source: { path: 'bio.md', line: 0, origin: 'linked' as const, uid: 'lc-abc' } };
    const c2 = { ...a, id: 'l2', front: 'Back', back: 'Front', source: { path: 'bio.md', line: 0, origin: 'linked' as const, uid: 'lc-abc', reverse: true } };
    const session = new ReviewSession([c1, c2], store, new Scheduler(), settings, T0);
    expect(session.counts()).toEqual({ newCount: 1, learning: 0, review: 0 });
    expect(session.buriedCount).toBe(1);
    session.rate(c1, 'easy', T0);
    expect(new ReviewSession([c1, c2], store, new Scheduler(), settings, T0 + MIN).current(T0 + MIN)).toBeNull();
  });

  it('unburies sibling cleanly on undo', () => {
    const store = freshStore();
    const cards = cardsFromNote('bio.md', 'A ::: B');
    const session = new ReviewSession(cards, store, new Scheduler(), settings, T0);
    const first = session.current(T0)!;
    session.rate(first, 'good', T0);
    expect(store.isSiblingBuried(siblingKey(cards[0])!, cards[1].id, T0)).toBe(true);
    session.undo();
    expect(store.isSiblingBuried(siblingKey(cards[0])!, cards[1].id, T0)).toBe(false);
    expect(session.current(T0)?.id).toBe(first.id);
  });

  it('persists buried siblings across store reload', async () => {
    const files = new Map<string, string>();
    const adapter = {
      read: async (n: string) => files.get(n) ?? null,
      write: async (n: string, c: string) => { files.set(n, c); },
      append: async () => {},
    };
    const store = new ReviewStateStore('/v', adapter);
    await store.load();
    const cards = cardsFromNote('bio.md', 'Term ::: Def');
    const session = new ReviewSession(cards, store, new Scheduler(), settings, T0);
    const first = session.current(T0)!;
    session.rate(first, 'good', T0);
    store.flush();
    await store.whenSaved();

    const reloaded = new ReviewStateStore('/v', adapter);
    await reloaded.load();
    expect(reloaded.isSiblingBuried(siblingKey(cards[0])!, cards[1].id, T0)).toBe(true);
    expect(reloaded.isSiblingBuried(siblingKey(cards[0])!, first.id, T0)).toBe(false);
    expect(reloaded.isSiblingBuried(siblingKey(cards[0])!, cards[1].id, T0 + DAY)).toBe(false);
  });
});

describe('anti-clustering', () => {
  it('spreads cards from different notes so consecutive cards do not share a source', () => {
    const items = ['A1', 'A2', 'A3', 'B1', 'B2', 'C1'];
    const ordered = declusterBySource(items, (s) => s[0]);
    expect(ordered).toHaveLength(items.length);
    for (let i = 1; i < ordered.length; i += 1) {
      expect(ordered[i][0]).not.toBe(ordered[i - 1][0]);
    }
    // Preserves relative order within each source group.
    expect(ordered.filter((s) => s.startsWith('A'))).toEqual(['A1', 'A2', 'A3']);
    expect(ordered.filter((s) => s.startsWith('B'))).toEqual(['B1', 'B2']);
  });

  it('handles empty, single, and single-source arrays', () => {
    expect(declusterBySource([], (x) => String(x))).toEqual([]);
    expect(declusterBySource(['A1'], (s) => s[0])).toEqual(['A1']);
    expect(declusterBySource(['A1', 'A2', 'A3'], (s) => s[0])).toEqual(['A1', 'A2', 'A3']);
  });

  it('avoids back-to-back cards from the same note during a ReviewSession', () => {
    const store = freshStore();
    const cards = [
      ...cardsFromNote('alpha.md', 'A1 :: 1\nA2 :: 2\nA3 :: 3'),
      ...cardsFromNote('beta.md', 'B1 :: 1\nB2 :: 2\nB3 :: 3'),
      ...cardsFromNote('gamma.md', 'C1 :: 1\nC2 :: 2'),
    ];
    const session = new ReviewSession(cards, store, new Scheduler(), settings, T0);
    const seenPaths: string[] = [];
    for (let i = 0; i < cards.length; i += 1) {
      const current = session.current(T0)!;
      seenPaths.push(current.source.path);
      session.rate(current, 'easy', T0);
    }
    expect(seenPaths).toHaveLength(8);
    for (let i = 1; i < seenPaths.length; i += 1) {
      expect(seenPaths[i]).not.toBe(seenPaths[i - 1]);
    }
  });
});
