/** Spaced-repetition domain types. Card content lives in markdown; review state in `.vault/srs-v2-*.json` (see srsShards.ts). */

import type { McqQuestion } from '../quiz/types';

export type Rating = 'again' | 'hard' | 'good' | 'easy';

export const RATINGS: readonly Rating[] = ['again', 'hard', 'good', 'easy'];

/** Where a card was written: vault-relative note path and 0-based line. */
export type CardSource = {
  path: string;
  /** 0-based line in the note; always 0 for linked cards. */
  line: number;
  /**
   * 'note' = written with card syntax; 'quiz' = a question in a `Quiz *.md` file;
   * 'linked' = made in the app and kept in `.vault/cards.json`, linked to `path`.
   */
  origin: 'note' | 'quiz' | 'linked';
  /** Explicit folder for standalone linked cards. */
  folder?: string;
  /** Linked cards only: the stored card this was built from. */
  uid?: string;
  /** Linked cards only: the generated reverse of a two-way card. */
  reverse?: boolean;
};

export type BasicCard = {
  kind: 'basic';
  id: string;
  front: string;
  back: string;
  source: CardSource;
};

export type ClozeCard = {
  kind: 'cloze';
  id: string;
  /** Block text with `{{…}}` markup (list markers stripped). */
  text: string;
  /** Which blanks this card hides; blanks sharing a group are hidden together. */
  group: string;
  source: CardSource;
};

export type McqCard = {
  kind: 'mcq';
  id: string;
  question: McqQuestion;
  source: CardSource;
};

export type ReviewCard = BasicCard | ClozeCard | McqCard;

/** A card before its id is assigned. */
export type CardDraft = ReviewCard extends infer C ? (C extends ReviewCard ? Omit<C, 'id'> : never) : never;

/** FSRS state, serialized with epoch-ms dates. */
export type SchedState = {
  due: number;
  stability: number;
  difficulty: number;
  elapsed_days: number;
  scheduled_days: number;
  learning_steps: number;
  reps: number;
  lapses: number;
  /** 0 new · 1 learning · 2 review · 3 relearning (ts-fsrs `State`). */
  state: number;
  last_review?: number;
};

/** Per-review telemetry recorded for future adaptive scheduling. */
export type ReviewMetrics = {
  /** Active milliseconds spent on the card before checking/revealing (excludes hidden/editing time). */
  latencyMs: number;
  /** Total wall-clock milliseconds from card display to check/reveal. */
  wallMs: number;
  /** Approximate word count of the card prompt (and MCQ options), for normalizing latency. */
  wordCount: number;
  /** Objective correctness when checkable (MCQ or typed cloze). */
  correct?: boolean;
  /** Rating inferred or suggested by the system before commit. */
  inferred?: Rating;
  /** True when the learner chose a different rating than the inferred/suggested one. */
  overridden?: boolean;
  /** This review used a generated alternative to the original wording. */
  variant?: boolean;
  /** FSRS recall probability estimate right before this review (0..1). */
  retrievability?: number;
  /** Selection changes or cloze edits/backspaces before checking. */
  changes?: number;
  /** True if the learner opened the source note before checking. */
  peeked?: boolean;
};

/** Compact per-card aggregate metrics stored on `StoredCard`. */
export type CardMetrics = {
  lastLatencyMs: number;
  emaLatencyMs: number;
  bestLatencyMs?: number;
  timedReviews: number;
  correct?: number;
  attempts?: number;
  overrides?: number;
};

/** Evidence and cadence for occasional automatic variations. */
export type VariantProgress = {
  /** Successful study days since the last difficult or missed answer, capped at two. */
  successfulDays: number;
  lastSuccessDay?: string;
  /** Successful original reviews since the last variant, capped at two. */
  originalReviews: number;
  /** Total variants shown, used to cycle through cached alternatives. */
  shown: number;
};

export type StoredCard = {
  /** Missing until the card is first reviewed (or enrolled from a quiz). */
  sched?: SchedState;
  /** Last known location + text, used to re-attach history after edits/renames. */
  path: string;
  kind: ReviewCard['kind'];
  fp: string;
  /** Quiz questions only enter review when enrolled (missed) or their quiz is enabled. */
  enrolled?: boolean;
  /** Set when the card vanished from the vault; pruned after a grace period. */
  orphanedAt?: number;
  /** Compact per-card review telemetry (latency EMA, objective accuracy, overrides). */
  stats?: CardMetrics;
  variants?: VariantProgress;
};

export type DayStats = { newSeen: number; reviews: number; again: number };

export type SrsFile = {
  version: 1;
  cards: Record<string, StoredCard>;
  /** Keyed by study day (`YYYY-MM-DD`, rolling over at 4am). */
  days: Record<string, DayStats>;
  /** Quiz paths whose every question is in review. */
  quizzes: Record<string, { enabled: boolean }>;
  /** Quiz attempts completed before this are already folded into review. */
  quizSyncAt: number;
  /** Sibling card keys buried until the next study day rollover (4am): key → card id kept active today. */
  buried?: { day: string; byKey: Record<string, string> };
};

export type { ReviewSettings } from '../settings/types';
