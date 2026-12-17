import { clozeDisplaySegments } from './parseNoteCards';
import { State } from './scheduler';
import type { CardMetrics, Rating, ReviewCard, ReviewMetrics, SchedState } from './types';

/** Grace period (ms) before auto-advancing on a correct one-click answer. */
export const AUTO_ADVANCE_MS = 850;

const BASE_REACTION_MS = 1200;
const MS_PER_WORD = 270;
const MCQ_OPTION_MS = 350;
const CODE_BLOCK_BONUS_MS = 1500;
const EASY_RATIO = 0.65;
const HARD_RATIO = 1.8;
const LATENCY_EMA_ALPHA = 0.3;

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/** Approximate readable word count of a card's prompt (and MCQ choices). */
export function cardWordCount(card: ReviewCard): number {
  if (card.kind === 'basic') return countWords(card.front);
  if (card.kind === 'cloze') {
    const visible = clozeDisplaySegments(card.text, card.group)
      .map((seg) => (seg.type === 'text' ? seg.value : seg.hidden ? (seg.hint ?? 'blank') : seg.answer))
      .join(' ');
    return countWords(visible);
  }
  return (
    countWords(card.question.prompt) +
    card.question.options.reduce((sum, option) => sum + countWords(option.text), 0)
  );
}

function hasCodeBlock(card: ReviewCard): boolean {
  if (card.kind === 'basic') return card.front.includes('```');
  if (card.kind === 'cloze') return card.text.includes('```');
  return card.question.prompt.includes('```') || card.question.options.some((o) => o.text.includes('```'));
}

/** Expected reading + decision time (ms) for a card based on length, options, and code. */
export function expectedLatencyMs(card: ReviewCard): number {
  const words = cardWordCount(card);
  const optionsBonus = card.kind === 'mcq' ? card.question.options.length * MCQ_OPTION_MS : 0;
  const codeBonus = hasCodeBlock(card) ? CODE_BLOCK_BONUS_MS : 0;
  return BASE_REACTION_MS + words * MS_PER_WORD + optionsBonus + codeBonus;
}

export type InferRatingInput = {
  card: ReviewCard;
  correct: boolean;
  latencyMs: number;
  sched?: SchedState;
  changes?: number;
  peeked?: boolean;
};

/**
 * Infer an FSRS rating from correctness, reading-normalized active latency,
 * and lightweight behavioral signals (note peeks, edits/switches, relearning).
 */
export function inferRating({
  card,
  correct,
  latencyMs,
  sched,
  changes = 0,
  peeked = false,
}: InferRatingInput): Rating {
  if (!correct) return 'again';
  if (peeked) return 'hard';

  const expected = expectedLatencyMs(card);
  const ratio = Math.max(0, latencyMs) / expected;

  let rating: Rating = ratio <= EASY_RATIO ? 'easy' : ratio <= HARD_RATIO ? 'good' : 'hard';

  // Significant hesitation or repeated edits dampens confidence.
  const editThreshold = card.kind === 'cloze' ? 3 : 1;
  const heavyThreshold = card.kind === 'cloze' ? 8 : 3;
  if (changes >= heavyThreshold && rating === 'good') rating = 'hard';
  else if (changes >= editThreshold && rating === 'easy') rating = 'good';

  // Don't jump a relearning card straight to Easy on its first recovery.
  if (sched?.state === State.Relearning && rating === 'easy') rating = 'good';

  return rating;
}

/** Fold a single review's telemetry into the compact per-card stats stored in the shard. */
export function updateCardMetrics(
  prev: CardMetrics | undefined,
  rating: Rating,
  metrics: ReviewMetrics,
): CardMetrics {
  const latency = Math.max(0, Math.round(metrics.latencyMs));
  const emaLatencyMs = prev
    ? Math.round(prev.emaLatencyMs * (1 - LATENCY_EMA_ALPHA) + latency * LATENCY_EMA_ALPHA)
    : latency;
  const passed = rating !== 'again';
  const bestLatencyMs = passed
    ? prev?.bestLatencyMs !== undefined
      ? Math.min(prev.bestLatencyMs, latency)
      : latency
    : prev?.bestLatencyMs;

  const next: CardMetrics = {
    lastLatencyMs: latency,
    emaLatencyMs,
    ...(bestLatencyMs !== undefined ? { bestLatencyMs } : {}),
    timedReviews: (prev?.timedReviews ?? 0) + 1,
  };

  if (typeof metrics.correct === 'boolean') {
    next.attempts = (prev?.attempts ?? 0) + 1;
    next.correct = (prev?.correct ?? 0) + (metrics.correct ? 1 : 0);
  } else if (prev?.attempts !== undefined) {
    next.attempts = prev.attempts;
    if (prev.correct !== undefined) next.correct = prev.correct;
  }

  const overrides = (prev?.overrides ?? 0) + (metrics.overridden ? 1 : 0);
  if (overrides > 0) next.overrides = overrides;

  return next;
}
