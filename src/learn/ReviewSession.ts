import type { ReviewStateStore } from './ReviewStateStore';
import { State, type Scheduler } from './scheduler';
import { studyDayEnd } from './studyDay';
import type { Rating, ReviewCard, ReviewMetrics, ReviewSettings } from './types';

/** Learning cards may be shown this early when nothing else is left (Anki's default). */
const LEARN_AHEAD_MS = 20 * 60_000;

export type QueueCounts = { newCount: number; learning: number; review: number };

/** Identity shared by sibling cards that prime each other (paired `:::`/`??`, multi-blank cloze). */
export function siblingKey(card: ReviewCard): string | null {
  if (card.source.origin === 'linked') {
    return card.source.uid ? `linked:${card.source.uid}` : null;
  }
  if (card.source.origin === 'note') {
    return `note:${card.source.path}:${card.source.line}`;
  }
  return null;
}

/** Grouping key for anti-clustering: avoid back-to-back cards from the same note (or folder for standalone linked cards). */
function sourceClusterKey(card: ReviewCard): string {
  if (card.source.path) return `p:${card.source.path}`;
  if (card.source.folder) return `f:${card.source.folder}`;
  return `id:${card.id}`;
}

/**
 * Reorder items so consecutive items come from different sources whenever possible.
 * Preserves priority order within each source and greedily picks the largest remaining
 * source that differs from the previous pick.
 */
export function declusterBySource<T>(items: T[], keyOf: (item: T) => string): T[] {
  if (items.length <= 1) return [...items];
  const groups = new Map<string, T[]>();
  const order: string[] = [];
  for (const item of items) {
    const key = keyOf(item);
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
      order.push(key);
    }
    bucket.push(item);
  }
  if (groups.size <= 1) return [...items];

  const out: T[] = [];
  let lastKey: string | null = null;
  while (out.length < items.length) {
    let bestKey: string | null = null;
    let bestLen = -1;
    // Pass 1: exclude the immediately previous source.
    for (const key of order) {
      const len = groups.get(key)!.length;
      if (len === 0 || key === lastKey) continue;
      if (len > bestLen) {
        bestKey = key;
        bestLen = len;
      }
    }
    // Fallback when only one source remains.
    if (bestKey === null) {
      for (const key of order) {
        const len = groups.get(key)!.length;
        if (len > bestLen) {
          bestKey = key;
          bestLen = len;
        }
      }
    }
    if (bestKey === null) break;
    out.push(groups.get(bestKey)!.shift()!);
    lastKey = bestKey;
  }
  return out;
}

type Buckets = { fresh: ReviewCard[]; learning: ReviewCard[]; review: ReviewCard[]; buried: ReviewCard[] };

function bucket(cards: ReviewCard[], store: ReviewStateStore, now: number): Buckets {
  const dayEnd = studyDayEnd(now);
  const out: Buckets = { fresh: [], learning: [], review: [], buried: [] };
  const enrolled: ReviewCard[] = [];
  const learningAll: ReviewCard[] = [];
  const reviewAll: ReviewCard[] = [];
  const enrolledAll: ReviewCard[] = [];
  const freshAll: ReviewCard[] = [];

  for (const card of cards) {
    if (!store.isActive(card)) continue;
    const entry = store.get(card.id);
    const sched = entry?.sched;
    if (!sched || sched.state === State.New) {
      (entry?.enrolled ? enrolledAll : freshAll).push(card);
    } else if (sched.state === State.Learning || sched.state === State.Relearning) {
      if (sched.due <= dayEnd) learningAll.push(card);
    } else if (sched.due <= dayEnd) {
      reviewAll.push(card);
    }
  }

  const due = (card: ReviewCard) => store.get(card.id)?.sched?.due ?? 0;
  learningAll.sort((a, b) => due(a) - due(b));
  reviewAll.sort((a, b) => due(a) - due(b));

  // Prefer the highest-priority sibling (learning > review > enrolled > new)
  // and bury any remaining siblings until the next study day rollover (4am).
  const seenSiblings = new Set<string>();
  const keepOrBury = (card: ReviewCard, target: ReviewCard[]) => {
    const key = siblingKey(card);
    if (key && (store.isSiblingBuried(key, card.id, now) || seenSiblings.has(key))) {
      out.buried.push(card);
      return;
    }
    if (key) seenSiblings.add(key);
    target.push(card);
  };

  for (const card of learningAll) keepOrBury(card, out.learning);
  for (const card of reviewAll) keepOrBury(card, out.review);
  for (const card of enrolledAll) keepOrBury(card, enrolled);
  for (const card of freshAll) keepOrBury(card, out.fresh);

  // Missed quiz questions go ahead of other new cards.
  out.fresh = [...enrolled, ...out.fresh];
  return out;
}

function limits(store: ReviewStateStore, settings: ReviewSettings, now: number) {
  const today = store.today(now);
  return {
    newLeft: Math.max(0, settings.newPerDay - today.newSeen),
    reviewLeft: Math.max(0, settings.maxReviewsPerDay - (today.reviews - today.newSeen)),
  };
}

function cappedCounts(available: QueueCounts, store: ReviewStateStore, settings: ReviewSettings, now: number): QueueCounts {
  const { newLeft, reviewLeft } = limits(store, settings, now);
  const learning = Math.min(reviewLeft, available.learning);
  return {
    newCount: Math.min(newLeft, available.newCount),
    learning,
    review: Math.min(reviewLeft - learning, available.review),
  };
}

/** What a deck has waiting today, after daily limits. */
export function queueCounts(cards: ReviewCard[], store: ReviewStateStore, settings: ReviewSettings, now: number): QueueCounts {
  const buckets = bucket(cards, store, now);
  return cappedCounts({
    newCount: buckets.fresh.length,
    learning: buckets.learning.length,
    review: buckets.review.length,
  }, store, settings, now);
}

/** Spread `extra` evenly through `base` so new cards don't all come at the end. */
function interleave<T>(base: T[], extra: T[]): T[] {
  if (extra.length === 0) return [...base];
  if (base.length === 0) return [...extra];
  const out: T[] = [];
  const step = (base.length + extra.length) / extra.length;
  let next = step / 2;
  let b = 0;
  let e = 0;
  for (let i = 0; i < base.length + extra.length; i += 1) {
    if (e < extra.length && (i >= next || b >= base.length)) {
      out.push(extra[e]);
      e += 1;
      next += step;
    } else {
      out.push(base[b]);
      b += 1;
    }
  }
  return out;
}

type HistoryEntry = {
  id: string;
  lastSourceBefore: string | null;
  buriedMain: string[];
  buriedLearning: string[];
};

/**
 * One sitting of review. Cards you miss (or that are still in learning steps)
 * come back later in the same session once their short interval has passed.
 * Sibling cards (paired `:::`/`??` directions or blanks from the same cloze)
 * are buried until the next study day, and same-note cards are de-clustered.
 */
export class ReviewSession {
  private cards = new Map<string, ReviewCard>();
  private main: string[];
  private learning: string[];
  private buried: ReviewCard[];
  private history: HistoryEntry[] = [];
  private lastSource: string | null = null;
  private lastReviewTime: number;
  reviewed = 0;

  constructor(
    cards: ReviewCard[],
    private store: ReviewStateStore,
    private scheduler: Scheduler,
    private settings: ReviewSettings,
    now: number,
  ) {
    for (const card of cards) this.cards.set(card.id, card);
    const buckets = bucket(cards, store, now);
    this.lastReviewTime = now;
    this.buried = buckets.buried;
    const counts = cappedCounts({
      newCount: buckets.fresh.length,
      learning: buckets.learning.length,
      review: buckets.review.length,
    }, store, settings, now);
    const reviewHead = declusterBySource(buckets.review.slice(0, counts.review), sourceClusterKey).map((card) => card.id);
    const newHead = declusterBySource(buckets.fresh.slice(0, counts.newCount), sourceClusterKey).map((card) => card.id);
    const interleaved = interleave(reviewHead, newHead);
    const spacedHead = declusterBySource(
      interleaved.map((id) => this.cards.get(id)!).filter(Boolean),
      sourceClusterKey,
    ).map((card) => card.id);
    this.main = [
      ...spacedHead,
      ...buckets.review.slice(counts.review).map((card) => card.id),
      ...buckets.fresh.slice(counts.newCount).map((card) => card.id),
    ];
    this.learning = declusterBySource(buckets.learning, sourceClusterKey).map((card) => card.id);
  }

  get buriedCount(): number {
    return this.buried.length;
  }

  private due(id: string): number {
    return this.store.get(id)?.sched?.due ?? 0;
  }

  private sortLearning(): void {
    this.learning.sort((a, b) => this.due(a) - this.due(b));
  }

  private clusterOf(id: string): string | null {
    const card = this.cards.get(id);
    return card ? sourceClusterKey(card) : null;
  }

  /** The card to show now, or null when finished (or only waiting on learning steps). */
  current(now: number): ReviewCard | null {
    const counts = this.counts(now);
    const learningHead = counts.learning ? this.learning[0] : undefined;
    if (learningHead && this.due(learningHead) <= now) {
      const dueLearning = this.learning.slice(0, counts.learning).filter((id) => this.due(id) <= now);
      const preferred = this.lastSource
        ? dueLearning.find((id) => this.clusterOf(id) !== this.lastSource)
        : undefined;
      return this.cards.get(preferred ?? dueLearning[0]) ?? null;
    }
    const isEligible = (id: string) => (this.isNew(id) ? counts.newCount > 0 : counts.review > 0);
    const preferredMain = this.lastSource
      ? this.main.find((id) => isEligible(id) && this.clusterOf(id) !== this.lastSource)
      : undefined;
    const next = preferredMain ?? this.main.find(isEligible);
    if (next) return this.cards.get(next) ?? null;
    if (learningHead && this.due(learningHead) <= now + LEARN_AHEAD_MS) return this.cards.get(learningHead) ?? null;
    return null;
  }

  /** When the next waiting learning card becomes due (null when nothing is waiting). */
  nextLearningDue(now = this.lastReviewTime): number | null {
    return this.counts(now).learning ? this.due(this.learning[0]) : null;
  }

  private isNew(id: string): boolean {
    const sched = this.store.get(id)?.sched;
    return !sched || sched.state === State.New;
  }

  counts(now = this.lastReviewTime): QueueCounts {
    const newCount = this.main.filter((id) => this.isNew(id)).length;
    return cappedCounts({
      newCount,
      learning: this.learning.length,
      review: this.main.length - newCount,
    }, this.store, this.settings, now);
  }

  /** The kind of queue a card is in, for colouring the counts. */
  queueOf(id: string): 'new' | 'learning' | 'review' {
    if (this.learning.includes(id)) return 'learning';
    return this.isNew(id) ? 'new' : 'review';
  }

  rate(card: ReviewCard, rating: Rating, now: number, metrics?: ReviewMetrics): void {
    this.lastReviewTime = now;
    const lastSourceBefore = this.lastSource;
    this.main = this.main.filter((id) => id !== card.id);
    this.learning = this.learning.filter((id) => id !== card.id);

    // Bury any other sibling cards still waiting in this session (and for the rest of today).
    const sibKey = siblingKey(card);
    const buriedMain: string[] = [];
    const buriedLearning: string[] = [];
    if (sibKey) {
      const isSibling = (id: string) => {
        const other = this.cards.get(id);
        return Boolean(other && other.id !== card.id && siblingKey(other) === sibKey);
      };
      this.main = this.main.filter((id) => {
        if (!isSibling(id)) return true;
        buriedMain.push(id);
        const other = this.cards.get(id);
        if (other) this.buried.push(other);
        return false;
      });
      this.learning = this.learning.filter((id) => {
        if (!isSibling(id)) return true;
        buriedLearning.push(id);
        const other = this.cards.get(id);
        if (other) this.buried.push(other);
        return false;
      });
    }

    const entry = this.store.review(card, rating, now, this.scheduler, metrics);
    if (sibKey) this.store.burySibling(sibKey, card.id, now);

    const sched = entry.sched!;
    if ((sched.state === State.Learning || sched.state === State.Relearning) && sched.due <= studyDayEnd(now)) {
      this.learning.push(card.id);
      this.sortLearning();
    }
    this.lastSource = sourceClusterKey(card);
    this.history.push({ id: card.id, lastSourceBefore, buriedMain, buriedLearning });
    this.reviewed += 1;
  }

  canUndo(): boolean {
    return this.history.length > 0;
  }

  undo(): void {
    const entry = this.history.pop();
    if (!entry) return;
    const { id, lastSourceBefore, buriedMain, buriedLearning } = entry;
    this.store.undo();
    this.learning = this.learning.filter((other) => other !== id);
    this.main = this.main.filter((other) => other !== id);
    const state = this.store.get(id)?.sched?.state;
    if (state === State.Learning || state === State.Relearning) {
      this.learning.push(id);
      this.sortLearning();
    } else {
      this.main.unshift(id);
    }
    if (buriedMain.length > 0 || buriedLearning.length > 0) {
      const restored = new Set([...buriedMain, ...buriedLearning]);
      this.buried = this.buried.filter((card) => !restored.has(card.id));
      for (const buriedId of buriedMain) {
        if (this.cards.has(buriedId) && !this.main.includes(buriedId)) this.main.push(buriedId);
      }
      for (const buriedId of buriedLearning) {
        if (this.cards.has(buriedId) && !this.learning.includes(buriedId)) this.learning.push(buriedId);
      }
      if (buriedLearning.length > 0) this.sortLearning();
    }
    this.lastSource = lastSourceBefore;
    this.reviewed = Math.max(0, this.reviewed - 1);
  }

  /** A card edited mid-session got new ids: keep its place in the queue under them. */
  rekey(migrations: Array<{ from: string; to: string }>, cards: ReviewCard[]): void {
    const renamed = new Map(migrations.map(({ from, to }) => [from, to]));
    const rename = (id: string) => renamed.get(id) ?? id;
    const byId = new Map(cards.map((card) => [card.id, card]));
    for (const [from, to] of renamed) {
      if (!this.cards.has(from)) continue;
      this.cards.delete(from);
      const card = byId.get(to);
      if (card) this.cards.set(to, card);
    }
    this.main = this.main.map(rename);
    this.learning = this.learning.map(rename);
    this.buried = this.buried.map((card) => byId.get(rename(card.id)) ?? card);
    this.history = this.history.map((entry) => ({
      ...entry,
      id: rename(entry.id),
      buriedMain: entry.buriedMain.map(rename),
      buriedLearning: entry.buriedLearning.map(rename),
    }));
  }

  /** Swap in fresh card content (a card edited mid-session) without changing the queue. */
  refresh(cards: ReviewCard[]): void {
    const byId = new Map(cards.map((card) => [card.id, card]));
    for (const card of cards) if (this.cards.has(card.id)) this.cards.set(card.id, card);
    this.buried = this.buried.map((card) => byId.get(card.id) ?? card);
  }

  /** Remove a deleted card from the active session. */
  remove(id: string): void {
    this.cards.delete(id);
    this.main = this.main.filter((other) => other !== id);
    this.learning = this.learning.filter((other) => other !== id);
    this.buried = this.buried.filter((card) => card.id !== id);
    this.history = this.history.filter((entry) => entry.id !== id);
  }
}
