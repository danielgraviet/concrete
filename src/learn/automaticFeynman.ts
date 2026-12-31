import { expectedLatencyMs } from './autoRate';
import type { FeynmanCard } from './feynmanJudge';
import { State } from './scheduler';
import { studyDay } from './studyDay';
import type { StoredCard } from './types';

/** Aggregate review outcomes over recent study days (for the user-history signal). */
export type FeynmanHistory = {
  reviews: number;
  again: number;
};

export type AutoFeynmanInput = {
  card: FeynmanCard;
  progress?: StoredCard;
  now: number;
  /** Recent vault-wide activity, when available. */
  history?: FeynmanHistory;
  /** True when the session cadence requires a Feynman prompt on this showing. */
  cadenceDue?: boolean;
};

/** At least one Feynman prompt in every this-many eligible cards. */
export const FEYNMAN_CADENCE_EVERY = 3;

/** Count of consecutive eligible showings before the next forced cadence prompt. */
export function nextCadenceCount(sinceLast: number, usedFeynman: boolean): number {
  return usedFeynman ? 0 : Math.min(FEYNMAN_CADENCE_EVERY - 1, sinceLast + 1);
}

export function isCadenceDue(sinceLast: number): boolean {
  return sinceLast >= FEYNMAN_CADENCE_EVERY - 1;
}

export type AutoFeynmanDecision = {
  enabled: boolean;
  score: number;
  reasons: string[];
};

const MIN_SCORE = 3;
const RECENT_STRUGGLE_MIN_REVIEWS = 5;
const RECENT_STRUGGLE_RATIO = 0.3;

const CONCEPTUAL_PROMPT = /\b(why|how|explain|compare|contrast|difference|differ|mechanism|cause|effect|trade-?off|derive|prove|reason|purpose|role)\b/i;

function promptFor(card: FeynmanCard): string {
  return card.kind === 'basic' ? card.front : card.text;
}

function isConceptualPrompt(card: FeynmanCard): boolean {
  return CONCEPTUAL_PROMPT.test(promptFor(card));
}

/**
 * Decide whether "smart" Feynman mode should open the explanation box for a card.
 *
 * Signals come from the card's own review history (lapses, relearning state,
 * difficulty, stability), prior attempt telemetry (objective accuracy, rating
 * overrides, latency relative to expected reading time), prompt style, and the
 * learner's recent vault-wide history. New/learning cards and cards that have
 * recently demonstrated durable recall stay in normal review.
 */
export function decideAutomaticFeynman({
  card,
  progress,
  now,
  history,
  cadenceDue = false,
}: AutoFeynmanInput): AutoFeynmanDecision {
  const cadenceDecision: AutoFeynmanDecision = {
    enabled: true,
    score: MIN_SCORE,
    reasons: ['cadence'],
  };
  const sched = progress?.sched;
  if (!sched || sched.state === State.New || sched.reps === 0) {
    return cadenceDue ? cadenceDecision : { enabled: false, score: 0, reasons: [] };
  }
  // Learning steps are for first exposure; auto mode waits for practiced cards
  // unless the session cadence needs its minimum Feynman prompt.
  if (sched.state === State.Learning) {
    return cadenceDue ? cadenceDecision : { enabled: false, score: 0, reasons: [] };
  }

  const variants = progress?.variants;
  const stats = progress?.stats;
  const attempts = stats?.attempts ?? 0;
  const accuracy = attempts > 0 ? (stats?.correct ?? 0) / attempts : null;

  // Durable success on two study days, with no active relapse or weak checks,
  // means the card does not need a forced explanation unless cadence asks for it.
  const mastered =
    (variants?.successfulDays ?? 0) >= 2 &&
    sched.state !== State.Relearning &&
    (accuracy === null || accuracy >= 0.8);
  if (mastered) return cadenceDue ? cadenceDecision : { enabled: false, score: 0, reasons: ['mastered'] };

  // A successful original review earlier today already covered this card. This
  // mainly prevents repeated auto-prompts for relearning steps on the same day.
  if ((variants?.successfulDays ?? 0) >= 1 && variants?.lastSuccessDay === studyDay(now)) {
    return cadenceDue ? cadenceDecision : { enabled: false, score: 0, reasons: ['already_succeeded_today'] };
  }

  let score = 0;
  const reasons: string[] = [];
  const add = (points: number, reason: string) => {
    score += points;
    reasons.push(reason);
  };

  if (sched.state === State.Relearning) add(3, 'relearning');
  if (sched.lapses >= 1) add(2, 'lapsed');
  if (sched.difficulty >= 6) add(1, 'hard');
  if (sched.reps >= 2 && sched.stability < 3) add(1, 'fragile');
  if (attempts >= 2 && accuracy !== null && accuracy < 0.75) add(2, 'low_accuracy');
  if ((stats?.overrides ?? 0) >= 1) add(1, 'overridden_rating');
  if ((stats?.emaLatencyMs ?? 0) > expectedLatencyMs(card) * 1.6) add(1, 'slow_recall');
  if (isConceptualPrompt(card)) add(1, 'conceptual_prompt');
  if (
    history &&
    history.reviews >= RECENT_STRUGGLE_MIN_REVIEWS &&
    history.again / history.reviews >= RECENT_STRUGGLE_RATIO
  ) {
    add(1, 'recent_struggle');
  }

  if (cadenceDue) {
    score = Math.max(score, MIN_SCORE);
    reasons.push('cadence');
  }
  return { enabled: cadenceDue || score >= MIN_SCORE, score, reasons };
}

export function shouldAutoFeynman(input: AutoFeynmanInput): boolean {
  return decideAutomaticFeynman(input).enabled;
}
