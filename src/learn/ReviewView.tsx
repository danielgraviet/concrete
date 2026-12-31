import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, DropdownMenu, IconButton } from '@radix-ui/themes';
import { Cross1Icon, DotsHorizontalIcon, ExternalLinkIcon, ResetIcon } from '@radix-ui/react-icons';
import type { QuizQuestion } from '../quiz/types';
import { noteTitle } from '../vault/fileTree';
import { AUTO_ADVANCE_MS, cardWordCount, inferRating } from './autoRate';
import { CardEditor } from './CardEditor';
import { CardFace, isCardCorrect, mcqOptions as shuffledMcqOptions, suggestedRating, type FaceState } from './CardFace';
import { clozeDisplaySegments } from './parseNoteCards';
import { canEditCard, type CardEdit } from './editCard';
import { variantAsReviewCard, type CardVariant, type CardVariantStore } from './cardVariants';
import { readyForAutomaticVariant } from './automaticVariants';
import { decideAutomaticFeynman, isCadenceDue, nextCadenceCount } from './automaticFeynman';
import { FeynmanFeedback } from './FeynmanFeedback';
import { cardFingerprint } from './cardId';
import { isFeynmanCard, type FeynmanCard, type FeynmanGrade } from './feynmanJudge';
import type { DynamicVariantsMode, FeynmanMode } from '../settings/types';
import type { ReviewSession } from './ReviewSession';
import { formatInterval, type Scheduler } from './scheduler';
import type { ReviewStateStore } from './ReviewStateStore';
import type { Rating, ReviewCard, ReviewMetrics } from './types';
import { RATINGS } from './types';
import posthog from '../posthog';

const RATING_LABEL: Record<Rating, string> = { again: 'Again', hard: 'Hard', good: 'Good', easy: 'Easy' };

type Props = {
  session: ReviewSession;
  deckLabel: string;
  store: ReviewStateStore;
  scheduler: Scheduler;
  typeCloze: boolean;
  oneClickReview?: boolean;
  feynmanMode?: FeynmanMode;
  /** Toggle Feynman teaching mode directly from the review screen. */
  onChangeFeynmanMode?: (mode: FeynmanMode) => void;
  /** Optional LLM judge callback for Feynman free-response mode (basic & cloze cards). */
  onJudgeFeynman?: (card: FeynmanCard, answer: string) => Promise<FeynmanGrade>;
  dynamicVariants?: DynamicVariantsMode;
  variantStore?: CardVariantStore;
  /** Generate & save dynamic variants for a real card (real card is always preserved). */
  onGenerateVariants?: (card: ReviewCard) => Promise<CardVariant[]>;
  onExit: () => void;
  onOpenSource: (card: ReviewCard) => void;
  /** Rewrite a card in its note. Resolves to an error message, or null once saved. */
  onEditCard: (card: ReviewCard, edit: CardEdit) => Promise<string | null>;
  onDeleteCard: (card: ReviewCard) => Promise<string | null>;
  /** The quiz question behind a quiz card, for editing it. */
  quizQuestionFor: (card: ReviewCard) => QuizQuestion | null;
};

type RevealMeta = {
  inferred?: Rating;
  autoAdvancing: boolean;
  metrics: ReviewMetrics;
};

type CardTiming = {
  key: string;
  wallStart: number;
  activeMs: number;
  segmentStart: number | null;
  frozen: { latencyMs: number; wallMs: number } | null;
};

let faceSeq = 0;

function freshFace(): FaceState {
  faceSeq += 1;
  return { revealed: false, seed: `${Date.now()}-${faceSeq}`, selected: [], typed: '' };
}

function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA' || Boolean(el?.isContentEditable);
}

function cardCopyText(card: ReviewCard): string {
  if (card.kind === 'basic') return `${card.front}\n\n${card.back}`;
  if (card.kind === 'cloze') {
    return clozeDisplaySegments(card.text, card.group)
      .map((segment) => segment.type === 'text' ? segment.value : segment.answer)
      .join('');
  }
  return [
    card.question.prompt,
    ...card.question.options.map((option) => `${option.correct ? '[x]' : '[ ]'} ${option.text}`),
  ].join('\n');
}

/** Full-width review: one card, reveal, rate. Everything is reachable from the keyboard. */
export function ReviewView({
  session,
  deckLabel,
  store,
  scheduler,
  typeCloze,
  oneClickReview = true,
  feynmanMode = 'smart',
  onChangeFeynmanMode,
  onJudgeFeynman,
  dynamicVariants = 'rotate',
  variantStore,
  onGenerateVariants,
  onExit,
  onOpenSource,
  onEditCard,
  onDeleteCard,
  quizQuestionFor,
}: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [face, setFace] = useState<FaceState>(freshFace);
  const [revealMeta, setRevealMeta] = useState<RevealMeta | null>(null);
  const [, setTick] = useState(0);
  /** Open editor; `question` is set when the card comes from a quiz. */
  const [editing, setEditing] = useState<{ question: QuizQuestion | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [feynmanOverride, setFeynmanOverride] = useState<boolean | null>(null);
  const [feynmanText, setFeynmanText] = useState('');
  const [feynmanGrading, setFeynmanGrading] = useState(false);
  const [feynmanGrade, setFeynmanGrade] = useState<FeynmanGrade | null>(null);
  const [feynmanError, setFeynmanError] = useState<string | null>(null);
  const [variantChoice, setVariantChoice] = useState<{ key: string; index: number } | null>(null);
  const automaticAttempts = useRef(new Set<string>());
  const feynmanCadence = useRef({ key: '', sinceLast: 0, processed: false, due: false });
  const variantVersion = useSyncExternalStore(
    variantStore?.subscribe ?? (() => () => {}),
    variantStore?.getVersion ?? (() => 0),
    () => 0,
  );
  const card = session.current(now);
  const counts = session.counts(now);
  const total = session.reviewed + counts.newCount + counts.learning + counts.review;
  const progress = total ? session.reviewed / total : 1;
  const cardKey = card ? `${card.id}:${face.seed}` : '';
  const activeCardKeyRef = useRef(cardKey);
  activeCardKeyRef.current = cardKey;
  const savedVariants = useMemo(
    () => (card && variantStore ? variantStore.get(card) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- variantStore.version updates on save
    [card, variantStore, variantVersion],
  );
  // Freeze the starting choice for this showing: a background result must never
  // replace the prompt while the learner is reading or writing an answer.
  const defaultVariantIndex = useMemo(
    () => card && variantStore && readyForAutomaticVariant(store.get(card.id))
      ? variantStore.pickStartIndex(card, store.get(card.id), dynamicVariants)
      : 0,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cache changes apply on the next showing
    [cardKey, card, variantStore, store, dynamicVariants],
  );
  const rawVariantIndex = variantChoice?.key === cardKey ? variantChoice.index : defaultVariantIndex;
  const activeVariantIndex = rawVariantIndex >= 1 && rawVariantIndex <= savedVariants.length ? rawVariantIndex : 0;
  const activeVariant = activeVariantIndex > 0 ? savedVariants[activeVariantIndex - 1] : null;
  const activeCard = useMemo(
    () => (card && activeVariant ? variantAsReviewCard(card, activeVariant) : card),
    [card, activeVariant],
  );
  const editable = card ? canEditCard(card) : false;
  const feynmanAvailable = Boolean(activeCard && onJudgeFeynman && feynmanMode !== 'off' && isFeynmanCard(activeCard));
  // Freeze the smart-mode suggestion for this showing, like the variant choice:
  // background history changes must not open/close the input while the learner types.
  const feynmanDecision = useMemo(() => {
    if (feynmanMode !== 'smart' || !feynmanAvailable || !card || !activeCard || !isFeynmanCard(activeCard)) return null;
    const cadence = feynmanCadence.current;
    if (cadence.key !== cardKey) {
      cadence.key = cardKey;
      cadence.processed = false;
    }
    const firstRun = !cadence.processed;
    if (firstRun) {
      cadence.processed = true;
      cadence.due = isCadenceDue(cadence.sinceLast);
    }
    const ts = Date.now();
    const decision = decideAutomaticFeynman({
      card: activeCard,
      progress: store.get(card.id),
      now: ts,
      history: store.recentHistory(ts),
      cadenceDue: cadence.due,
    });
    if (firstRun) cadence.sinceLast = nextCadenceCount(cadence.sinceLast, decision.enabled);
    return decision;
  }, [cardKey, activeCard, card, feynmanAvailable, feynmanMode, store]);
  const autoFeynman = feynmanDecision?.enabled === true;
  const feynmanOpen = feynmanOverride ?? (feynmanMode === 'always' || autoFeynman);
  const showFeynmanInput = Boolean(feynmanAvailable && !face.revealed && !editing && feynmanOpen);
  const toggleFeynman = useCallback(() => {
    const next = !feynmanOpen;
    // Manually opening the explain box counts as this window's Feynman prompt.
    if (next) feynmanCadence.current.sinceLast = 0;
    setFeynmanOverride(next);
  }, [feynmanOpen]);
  const isMultiMcq = activeCard?.kind === 'mcq' && activeCard.question.options.filter((o) => o.correct).length > 1;
  const oneClickMcq = oneClickReview && activeCard?.kind === 'mcq' && !isMultiMcq;

  const timingRef = useRef<CardTiming>({
    key: cardKey,
    wallStart: Date.now(),
    activeMs: 0,
    segmentStart: card && !editing && document.visibilityState === 'visible' ? Date.now() : null,
    frozen: null,
  });
  const changesRef = useRef(0);
  const peekedRef = useRef(false);
  const autoTimerRef = useRef<number | null>(null);
  const committedKeyRef = useRef<string | null>(null);
  const commitRef = useRef<(rating: Rating, metaOverride?: RevealMeta | null) => void>(() => {});

  const cancelAutoAdvance = useCallback(() => {
    if (autoTimerRef.current !== null) {
      window.clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
  }, []);

  // Track active reading/thinking time per card showing; pause when hidden, blurred, editing, or revealed.
  useEffect(() => {
    const t = timingRef.current;
    if (t.key !== cardKey) {
      const ts = Date.now();
      timingRef.current = {
        key: cardKey,
        wallStart: ts,
        activeMs: 0,
        segmentStart: cardKey && !face.revealed && !editing && document.visibilityState === 'visible' ? ts : null,
        frozen: null,
      };
      changesRef.current = 0;
      peekedRef.current = false;
      committedKeyRef.current = null;
      setFeynmanOverride(null);
      setFeynmanText('');
      setFeynmanGrading(false);
      setFeynmanGrade(null);
      setFeynmanError(null);
    }

    const pause = () => {
      const cur = timingRef.current;
      if (cur.segmentStart === null) return;
      cur.activeMs += Math.max(0, Date.now() - cur.segmentStart);
      cur.segmentStart = null;
    };
    const resume = () => {
      const cur = timingRef.current;
      if (!cur.key || cur.frozen || cur.segmentStart !== null) return;
      if (face.revealed || editing || document.visibilityState !== 'visible') return;
      cur.segmentStart = Date.now();
    };

    if (!cardKey || face.revealed || editing || document.visibilityState !== 'visible') pause();
    else resume();

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') pause();
      else resume();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', pause);
    window.addEventListener('focus', resume);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', pause);
      window.removeEventListener('focus', resume);
    };
  }, [cardKey, editing, face.revealed]);

  useEffect(() => () => cancelAutoAdvance(), [cancelAutoAdvance]);

  const freezeTiming = useCallback((): { latencyMs: number; wallMs: number } => {
    const cur = timingRef.current;
    if (cur.key !== cardKey) return { latencyMs: 0, wallMs: 0 };
    if (cur.frozen) return cur.frozen;
    const ts = Date.now();
    const activeMs = cur.activeMs + (cur.segmentStart !== null ? Math.max(0, ts - cur.segmentStart) : 0);
    cur.activeMs = activeMs;
    cur.segmentStart = null;
    cur.frozen = { latencyMs: activeMs, wallMs: Math.max(0, ts - cur.wallStart) };
    return cur.frozen;
  }, [cardKey]);

  // Nothing showable yet but learning cards are waiting: wake up when one is due.
  const nextDue = card ? null : session.nextLearningDue(now);
  useEffect(() => {
    if (nextDue === null) return;
    const wait = Math.max(1000, nextDue - Date.now() - 20 * 60_000);
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(wait, 60_000));
    return () => window.clearTimeout(timer);
  }, [nextDue, now]);

  const preview = useMemo(
    () => (card ? scheduler.preview(store.get(card.id)?.sched, Date.now()) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recompute per card/reveal
    [card?.id, face.revealed, scheduler],
  );

  const commitRating = useCallback(
    (rating: Rating, metaOverride?: RevealMeta | null) => {
      cancelAutoAdvance();
      if (!card || committedKeyRef.current === cardKey) return;
      committedKeyRef.current = cardKey;
      const meta = metaOverride ?? revealMeta;
      const baseMetrics = meta?.metrics ?? {
        ...freezeTiming(),
        wordCount: cardWordCount(activeCard ?? card),
        changes: changesRef.current,
        peeked: peekedRef.current,
      };
      const metrics: ReviewMetrics = {
        ...baseMetrics,
        variant: Boolean(activeVariant),
        ...(meta?.inferred ? { overridden: rating !== meta.inferred } : {}),
      };
      const at = Date.now();
      session.rate(card, rating, at, metrics);
      posthog.capture('flashcard_reviewed', {
        rating,
        card_kind: card.kind,
        variant_style: activeVariant?.style ?? 'original',
        correct: metrics.correct,
        overridden: metrics.overridden,
      });
      setRevealMeta(null);
      setFace(freshFace());
      setNow(at);
    },
    [activeCard, activeVariant, cancelAutoAdvance, card, cardKey, freezeTiming, revealMeta, session],
  );
  commitRef.current = commitRating;

  const reveal = useCallback(
    (nextFaceOverride?: FaceState) => {
      if (!card || !activeCard || face.revealed) return;
      const activeFace = nextFaceOverride ?? face;
      if (activeCard.kind === 'mcq' && activeFace.selected.length === 0) return;

      const { latencyMs, wallMs } = freezeTiming();
      const correct = isCardCorrect(activeCard, activeFace, typeCloze);
      const sched = store.get(card.id)?.sched;
      const inferred =
        correct !== undefined
          ? inferRating({
              card: activeCard,
              correct,
              latencyMs,
              sched,
              changes: changesRef.current,
              peeked: peekedRef.current,
            })
          : undefined;
      const metrics: ReviewMetrics = {
        latencyMs,
        wallMs,
        wordCount: cardWordCount(activeCard),
        ...(correct !== undefined ? { correct } : {}),
        ...(inferred ? { inferred } : {}),
        changes: changesRef.current,
        peeked: peekedRef.current,
      };
      const autoAdvancing = Boolean(oneClickReview && correct === true && inferred);
      const meta: RevealMeta = { inferred, autoAdvancing, metrics };

      cancelAutoAdvance();
      setFace({ ...activeFace, revealed: true });
      setRevealMeta(meta);

      if (autoAdvancing && inferred) {
        autoTimerRef.current = window.setTimeout(() => {
          commitRef.current(inferred, meta);
        }, AUTO_ADVANCE_MS);
      }
    },
    [activeCard, cancelAutoAdvance, card, face, freezeTiming, oneClickReview, store, typeCloze],
  );

  const rate = useCallback(
    (rating: Rating) => {
      if (!card || !face.revealed) return;
      commitRating(rating);
    },
    [card, commitRating, face.revealed],
  );

  const undo = useCallback(() => {
    cancelAutoAdvance();
    if (!session.canUndo()) return;
    session.undo();
    setRevealMeta(null);
    setFace(freshFace());
    setNow(Date.now());
    setTick((n) => n + 1);
  }, [cancelAutoAdvance, session]);

  const toggleOption = useCallback(
    (id: string) => {
      if (!activeCard || activeCard.kind !== 'mcq' || face.revealed) return;
      const multi = activeCard.question.options.filter((o) => o.correct).length > 1;
      if (oneClickReview && !multi) {
        reveal({ ...face, selected: [id] });
        return;
      }
      if (multi ? face.selected.includes(id) : face.selected.length > 0 && face.selected[0] !== id) {
        changesRef.current += 1;
      }
      setFace((current) => ({
        ...current,
        selected: multi
          ? current.selected.includes(id)
            ? current.selected.filter((other) => other !== id)
            : [...current.selected, id]
          : [id],
      }));
    },
    [activeCard, face, oneClickReview, reveal],
  );

  const openSource = useCallback(
    (target: ReviewCard) => {
      if (!face.revealed) peekedRef.current = true;
      onOpenSource(target);
    },
    [face.revealed, onOpenSource],
  );

  const exitReview = useCallback(() => {
    if (autoTimerRef.current !== null && revealMeta?.autoAdvancing && revealMeta.inferred && card && face.revealed) {
      commitRating(revealMeta.inferred, revealMeta);
    } else {
      cancelAutoAdvance();
    }
    onExit();
  }, [cancelAutoAdvance, card, commitRating, face.revealed, onExit, revealMeta]);

  const submitFeynman = useCallback(async () => {
    if (!activeCard || !onJudgeFeynman || !isFeynmanCard(activeCard) || face.revealed || feynmanGrading) return;
    const submittedKey = cardKey;
    const answer = feynmanText;
    const { latencyMs, wallMs } = freezeTiming();
    setFeynmanGrading(true);
    setFeynmanError(null);
    try {
      const grade = await onJudgeFeynman(activeCard, answer);
      if (activeCardKeyRef.current !== submittedKey) return;
      const metrics: ReviewMetrics = {
        latencyMs,
        wallMs,
        wordCount: cardWordCount(activeCard),
        correct: grade.score >= 1,
        inferred: grade.rating,
        changes: changesRef.current,
        peeked: peekedRef.current,
      };
      cancelAutoAdvance();
      setFeynmanGrade(grade);
      setFace((current) => ({ ...current, revealed: true }));
      // Never auto-advance after Feynman grading so the learner reads the feedback.
      setRevealMeta({ inferred: grade.rating, autoAdvancing: false, metrics });
    } catch (error) {
      if (activeCardKeyRef.current !== submittedKey) return;
      setFeynmanError(error instanceof Error ? error.message : 'Could not grade your explanation.');
    } finally {
      if (activeCardKeyRef.current === submittedKey) setFeynmanGrading(false);
    }
  }, [activeCard, cancelAutoAdvance, cardKey, face.revealed, feynmanGrading, feynmanText, freezeTiming, onJudgeFeynman]);

  const selectVariantIndex = useCallback(
    (nextIndex: number) => {
      cancelAutoAdvance();
      setVariantChoice({ key: cardKey, index: nextIndex });
      setRevealMeta(null);
      setFeynmanGrade(null);
      setFeynmanError(null);
      setFeynmanOverride(null);
      setFeynmanText('');
      setFace((current) => ({ ...current, revealed: false, selected: [], typed: '' }));
    },
    [cancelAutoAdvance, cardKey],
  );

  useEffect(() => {
    if (!card || !variantStore || !onGenerateVariants || dynamicVariants !== 'rotate'
      || !variantStore.isLoaded || savedVariants.length > 0 || !readyForAutomaticVariant(store.get(card.id))) return;
    const attemptKey = `${card.id}:${cardFingerprint(card)}`;
    if (automaticAttempts.current.has(attemptKey)) return;
    automaticAttempts.current.add(attemptKey);
    // Cache for later reviews, even if the learner moves on before generation finishes.
    void onGenerateVariants(card).then((variants) => {
      if (variants.length > 0) variantStore.set(card, variants);
    }).catch(() => {
      // Keep the original on provider failure; retry in a later session.
    });
  }, [card, cardKey, dynamicVariants, onGenerateVariants, savedVariants.length, store, variantStore, variantVersion]);

  const startEdit = useCallback(() => {
    cancelAutoAdvance();
    setRevealMeta((prev) => (prev ? { ...prev, autoAdvancing: false } : null));
    if (!card || !canEditCard(card)) return;
    if (card.source.origin !== 'quiz') {
      setEditing({ question: null });
      return;
    }
    const question = quizQuestionFor(card);
    // The quiz changed under us: fall back to opening it.
    if (question) setEditing({ question });
    else openSource(card);
  }, [cancelAutoAdvance, card, openSource, quizQuestionFor]);

  const saveEdit = useCallback(
    async (edit: CardEdit) => {
      if (!card) return null;
      const error = await onEditCard(card, edit);
      if (error) return error;
      // The edited card keeps its place (and whether its answer is showing).
      setEditing(null);
      setTick((n) => n + 1);
      return null;
    },
    [card, onEditCard],
  );

  const deleteCard = useCallback(async () => {
    cancelAutoAdvance();
    if (!card) return null;
    const error = await onDeleteCard(card);
    if (error) return error;
    session.remove(card.id);
    setEditing(null);
    setRevealMeta(null);
    setFace(freshFace());
    setNow(Date.now());
    setTick((n) => n + 1);
    return null;
  }, [cancelAutoAdvance, card, onDeleteCard, session]);

  const copyCard = useCallback(async () => {
    if (!activeCard) return;
    try {
      await navigator.clipboard.writeText(cardCopyText(activeCard));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  }, [activeCard]);

  const mcqOptions = useMemo(() => (activeCard?.kind === 'mcq' ? shuffledMcqOptions(activeCard, face.seed) : []), [activeCard, face.seed]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // The editor handles its own keys (Esc cancels the edit, not the review).
      if (editing || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('[role="menu"], [role="dialog"]')) return;
      if (event.target instanceof Element && event.target.closest('button, summary') && [' ', 'Enter'].includes(event.key)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
          event.preventDefault();
          undo();
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        exitReview();
        return;
      }
      if (isTyping(event.target)) return;
      const key = event.key.toLowerCase();
      if (key === 'u') {
        event.preventDefault();
        undo();
        return;
      }
      if (!card) return;
      if ((key === 'o' && card.source.path) || (key === 'e' && !canEditCard(card))) {
        event.preventDefault();
        openSource(card);
        return;
      }
      if (key === 'e') {
        event.preventDefault();
        startEdit();
        return;
      }
      if (!face.revealed && key === 'f' && feynmanAvailable && feynmanMode === 'smart') {
        event.preventDefault();
        toggleFeynman();
        return;
      }
      if (!face.revealed) {
        if (activeCard?.kind === 'mcq') {
          const byLetter = mcqOptions.find((o) => o.letter.toLowerCase() === key);
          const byNumber = /^[1-9]$/.test(key) ? mcqOptions[Number(key) - 1] : undefined;
          const option = byLetter ?? byNumber;
          if (option) {
            event.preventDefault();
            toggleOption(option.id);
            return;
          }
        }
        if (key === ' ' || key === 'enter') {
          event.preventDefault();
          reveal();
        }
        return;
      }
      const index = ['1', '2', '3', '4'].indexOf(key);
      if (index >= 0) {
        event.preventDefault();
        rate(RATINGS[index]);
        return;
      }
      if (key === ' ' || key === 'enter') {
        event.preventDefault();
        rate(revealMeta?.inferred ?? suggestedRating(activeCard ?? card, face, typeCloze));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeCard, card, editing, exitReview, face, feynmanAvailable, feynmanMode, mcqOptions, openSource, rate, reveal, revealMeta?.inferred, startEdit, toggleFeynman, toggleOption, typeCloze, undo]);

  const queue = card ? session.queueOf(card.id) : null;
  const suggested = activeCard && face.revealed ? (revealMeta?.inferred ?? suggestedRating(activeCard, face, typeCloze)) : null;

  return (
    <div className="srs-review">
      <header className="srs-review-head">
        <div className="srs-review-title">
          <span className="srs-review-deck">{deckLabel}</span>
          <span className="srs-counts" aria-label="Cards left">
            <span className={`srs-count-new ${queue === 'new' ? 'current' : ''}`} title="New">{counts.newCount}</span>
            <span className={`srs-count-learning ${queue === 'learning' ? 'current' : ''}`} title="Learning">{counts.learning}</span>
            <span className={`srs-count-review ${queue === 'review' ? 'current' : ''}`} title="To review">{counts.review}</span>
          </span>
        </div>
        <div className="srs-review-tools">
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>
              <IconButton size="1" variant="ghost" color="gray" aria-label="Review options"><DotsHorizontalIcon /></IconButton>
            </DropdownMenu.Trigger>
            <DropdownMenu.Content>
              {card ? <DropdownMenu.Item onSelect={() => void copyCard()}>{copied ? 'Copied' : 'Copy card'}</DropdownMenu.Item> : null}
              {editable && !editing ? <DropdownMenu.Item onSelect={startEdit}>Edit original card</DropdownMenu.Item> : null}
              {activeVariant ? <DropdownMenu.Item onSelect={() => selectVariantIndex(0)}>Show original card</DropdownMenu.Item> : null}
              {onChangeFeynmanMode && onJudgeFeynman ? (
                <DropdownMenu.Sub>
                  <DropdownMenu.SubTrigger>Feynman mode</DropdownMenu.SubTrigger>
                  <DropdownMenu.SubContent>
                    <DropdownMenu.RadioGroup value={feynmanMode} onValueChange={(mode) => {
                      onChangeFeynmanMode(mode as FeynmanMode);
                      setFeynmanOverride(null);
                      feynmanCadence.current = { key: '', sinceLast: 0, processed: false, due: false };
                    }}>
                      <DropdownMenu.RadioItem value="smart">Auto (smart)</DropdownMenu.RadioItem>
                      <DropdownMenu.RadioItem value="always">Always on</DropdownMenu.RadioItem>
                      <DropdownMenu.RadioItem value="off">Off</DropdownMenu.RadioItem>
                    </DropdownMenu.RadioGroup>
                  </DropdownMenu.SubContent>
                </DropdownMenu.Sub>
              ) : null}
            </DropdownMenu.Content>
          </DropdownMenu.Root>
          <IconButton size="1" variant="ghost" color="gray" aria-label="Undo last rating (U)" title="Undo (U)" disabled={!session.canUndo()} onClick={undo}>
            <ResetIcon />
          </IconButton>
          <IconButton size="1" variant="ghost" color="gray" aria-label="Exit review (Esc)" title="Exit (Esc)" onClick={exitReview}>
            <Cross1Icon />
          </IconButton>
        </div>
      </header>
      <div className="srs-progress" aria-hidden>
        <span style={{ width: `${Math.round(progress * 100)}%` }} />
      </div>

      {card ? (
        <>
          <article className="srs-card" key={card.id}>
            <div className="srs-card-meta">
              {card.source.path ? <button type="button" className="srs-source" title="Open the note (O)" onClick={() => openSource(card)}>
                {noteTitle(card.source.path)} <ExternalLinkIcon width={11} height={11} />
              </button> : <span className="srs-source">{card.source.folder || 'Unsorted'}</span>}
              <span className="srs-card-meta-right">
                <span className="srs-kind">{(activeCard ?? card).kind === 'mcq' ? 'multiple choice' : (activeCard ?? card).kind}</span>
                {feynmanAvailable && !face.revealed && !editing && feynmanMode === 'smart' ? (
                  <button
                    type="button"
                    className={`srs-mode-pill ${feynmanOpen ? 'active' : ''}`}
                    title={autoFeynman ? 'Smart mode: explaining helps this card — press F to skip' : 'Explain in your own words (F)'}
                    onClick={toggleFeynman}
                  >
                    Explain
                  </button>
                ) : null}
              </span>
            </div>
            {editing ? (
              <CardEditor card={card} question={editing.question} onSave={saveEdit} onDelete={deleteCard} onCancel={() => setEditing(null)} />
            ) : (
              <CardFace
                card={activeCard ?? card}
                state={feynmanGrade ? { ...face, revealed: false } : face}
                typeCloze={typeCloze && !showFeynmanInput && !feynmanGrade}
                onToggleOption={toggleOption}
                onTyped={(typed) => {
                  if (typed.length < face.typed.length) changesRef.current += 1;
                  setFace((current) => ({ ...current, typed }));
                }}
                onSubmit={() => (face.revealed ? rate(suggested ?? suggestedRating(activeCard ?? card, face, typeCloze)) : reveal())}
              />
            )}
            {showFeynmanInput ? (
              <div className="srs-feynman-box">
                <label className="srs-editor-label" htmlFor="srs-feynman-input">
                  Explain in your own words — why does this work?
                </label>
                <textarea
                  id="srs-feynman-input"
                  className="srs-feynman-input"
                  autoFocus
                  rows={3}
                  maxLength={4000}
                  disabled={feynmanGrading}
                  placeholder="Write a quick intuitive explanation (no need for exact wording)…"
                  value={feynmanText}
                  onChange={(event) => {
                    if (event.target.value.length < feynmanText.length) changesRef.current += 1;
                    setFeynmanText(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      event.stopPropagation();
                      void submitFeynman();
                    } else if (event.key === 'Escape' && feynmanMode === 'smart') {
                      event.preventDefault();
                      event.stopPropagation();
                      setFeynmanOverride(false);
                    }
                  }}
                />
                {feynmanError ? <p className="srs-editor-error">{feynmanError}</p> : null}
              </div>
            ) : null}
            {face.revealed && feynmanGrade && activeCard && isFeynmanCard(activeCard) ? (
              <FeynmanFeedback card={activeCard} grade={feynmanGrade} />
            ) : null}
          </article>

          {editing ? null : (
            <>
              <footer className="srs-actions">
                {!face.revealed ? (
                  showFeynmanInput ? (
                    <div className="srs-feynman-actions">
                      <Button
                        size="2"
                        variant="ghost"
                        color="gray"
                        disabled={feynmanGrading}
                        onClick={() => reveal()}
                      >
                        Show answer
                      </Button>
                      <Button
                        size="3"
                        highContrast
                        className="srs-reveal"
                        disabled={feynmanGrading}
                        onClick={() => void submitFeynman()}
                      >
                        {feynmanGrading ? 'Grading…' : 'Check explanation'}
                      </Button>
                    </div>
                  ) : oneClickMcq ? (
                    <span className="srs-muted srs-auto-prompt">Pick an answer — checks automatically</span>
                  ) : (
                    <Button size="3" highContrast className="srs-reveal" disabled={(activeCard ?? card).kind === 'mcq' && face.selected.length === 0} onClick={() => reveal()}>
                      {(activeCard ?? card).kind === 'mcq' ? 'Check' : 'Show answer'}
                    </Button>
                  )
                ) : (
                  <div className="srs-review-next">
                    {feynmanGrade && suggested ? (
                      <>
                        <Button size="3" highContrast onClick={() => rate(suggested)}>Continue</Button>
                      </>
                    ) : null}
                  {!feynmanGrade ? (
                  <div className="srs-ratings">
                    {RATINGS.map((rating, index) => {
                      const isSuggested = suggested === rating;
                      const isAuto = Boolean(isSuggested && revealMeta?.autoAdvancing);
                      return (
                        <button
                          key={rating}
                          type="button"
                          className={`srs-rate srs-rate-${rating} ${isSuggested ? 'suggested' : ''} ${isAuto ? 'auto-advancing' : ''}`}
                          onClick={() => rate(rating)}
                        >
                          <span className="srs-rate-interval">{preview ? formatInterval(preview[rating] - Date.now()) : ''}</span>
                          <span className="srs-rate-label">{RATING_LABEL[rating]}</span>
                          <kbd>{index + 1}</kbd>
                        </button>
                      );
                    })}
                  </div>
                  ) : null}
                  </div>
                )}
              </footer>
            </>
          )}
        </>
      ) : (
        <div className="srs-done">
          <strong>{session.reviewed ? 'Session complete' : 'Nothing due'}</strong>
          <span>
            {session.reviewed
              ? `${session.reviewed} review${session.reviewed === 1 ? '' : 's'} done.`
              : 'No cards in this deck need review right now.'}
          </span>
          {nextDue !== null ? (
            <span className="srs-muted">
              {counts.learning} card{counts.learning === 1 ? '' : 's'} still learning — back in{' '}
              {formatInterval(Math.max(0, nextDue - Date.now()))}. Keep this open or come back later.
            </span>
          ) : null}
          {session.buriedCount > 0 ? (
            <span className="srs-muted">
              {session.buriedCount} sibling card{session.buriedCount === 1 ? '' : 's'} buried until tomorrow to avoid spoiling recall.
            </span>
          ) : null}
          <div className="srs-done-actions">
            {session.canUndo() ? (
              <Button variant="soft" color="gray" onClick={undo}>
                Undo last
              </Button>
            ) : null}
            <Button highContrast onClick={onExit}>
              Back to notes
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
