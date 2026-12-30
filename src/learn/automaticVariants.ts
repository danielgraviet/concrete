import { State } from './scheduler';
import { studyDay } from './studyDay';
import type { Rating, ReviewMetrics, StoredCard, VariantProgress } from './types';

/** Require demonstrated recall on two study days, including after any setback. */
export function readyForAutomaticVariant(progress: StoredCard | undefined): boolean {
  const sched = progress?.sched;
  return Boolean(sched && sched.state === State.Review && sched.reps >= 2 && sched.stability >= 2
    && (progress?.variants?.successfulDays ?? 0) >= 2);
}

/** Two familiar reviews between variations, rotating through cached alternatives. */
export function automaticVariantIndex(progress: StoredCard | undefined, variantCount: number): number {
  if (!readyForAutomaticVariant(progress) || variantCount === 0
    || (progress?.variants?.originalReviews ?? 0) < 2) return 0;
  return (progress?.variants?.shown ?? 0) % variantCount + 1;
}

/** Small per-card state survives reloads and is restored with the review's undo. */
export function updateVariantProgress(
  previous: VariantProgress | undefined,
  rating: Rating,
  now: number,
  metrics?: ReviewMetrics,
): VariantProgress {
  const shown = (previous?.shown ?? 0) + (metrics?.variant ? 1 : 0);
  if (rating === 'again' || rating === 'hard' || metrics?.correct === false || metrics?.peeked) {
    return { successfulDays: 0, originalReviews: 0, shown };
  }
  const day = studyDay(now);
  return {
    successfulDays: Math.min(2, (previous?.successfulDays ?? 0) + (previous?.lastSuccessDay === day ? 0 : 1)),
    lastSuccessDay: day,
    originalReviews: metrics?.variant ? 0 : Math.min(2, (previous?.originalReviews ?? 0) + 1),
    shown,
  };
}
