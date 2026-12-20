import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, IconButton } from '@radix-ui/themes';
import { CheckIcon, CopyIcon, Cross1Icon, ExternalLinkIcon, Pencil1Icon, ResetIcon } from '@radix-ui/react-icons';
import type { QuizQuestion } from '../quiz/types';
import { noteTitle } from '../vault/fileTree';
import { AUTO_ADVANCE_MS, cardWordCount, inferRating } from './autoRate';
import { CardEditor } from './CardEditor';
import { CardFace, isCardCorrect, mcqOptions as shuffledMcqOptions, suggestedRating, type FaceState } from './CardFace';
import { clozeDisplaySegments } from './parseNoteCards';
import { canEditCard, type CardEdit } from './editCard';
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
  const card = session.current(now);
  const editable = card ? canEditCard(card) : false;
  const counts = session.counts(now);
  const total = session.reviewed + counts.newCount + counts.learning + counts.review;
  const progress = total ? session.reviewed / total : 1;
  const cardKey = card ? `${card.id}:${face.seed}` : '';
  const isMultiMcq = card?.kind === 'mcq' && card.question.options.filter((o) => o.correct).length > 1;
  const oneClickMcq = oneClickReview && card?.kind === 'mcq' && !isMultiMcq;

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
        wordCount: cardWordCount(card),
        changes: changesRef.current,
        peeked: peekedRef.current,
      };
      const metrics: ReviewMetrics = {
        ...baseMetrics,
        ...(meta?.inferred ? { overridden: rating !== meta.inferred } : {}),
      };
      const at = Date.now();
      session.rate(card, rating, at, metrics);
      posthog.capture('flashcard_reviewed', {
        rating,
        card_kind: card.kind,
        correct: metrics.correct,
        overridden: metrics.overridden,
      });
      setRevealMeta(null);
      setFace(freshFace());
      setNow(at);
    },
    [cancelAutoAdvance, card, cardKey, freezeTiming, revealMeta, session],
  );
  commitRef.current = commitRating;

  const reveal = useCallback(
    (nextFaceOverride?: FaceState) => {
      if (!card || face.revealed) return;
      const activeFace = nextFaceOverride ?? face;
      if (card.kind === 'mcq' && activeFace.selected.length === 0) return;

      const { latencyMs, wallMs } = freezeTiming();
      const correct = isCardCorrect(card, activeFace, typeCloze);
      const sched = store.get(card.id)?.sched;
      const inferred =
        correct !== undefined
          ? inferRating({
              card,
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
        wordCount: cardWordCount(card),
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
    [cancelAutoAdvance, card, face, freezeTiming, oneClickReview, store, typeCloze],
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
      if (!card || card.kind !== 'mcq' || face.revealed) return;
      const multi = card.question.options.filter((o) => o.correct).length > 1;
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
    [card, face, oneClickReview, reveal],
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
    if (!card) return;
    try {
      await navigator.clipboard.writeText(cardCopyText(card));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      setCopied(false);
    }
  }, [card]);

  const mcqOptions = useMemo(() => (card?.kind === 'mcq' ? shuffledMcqOptions(card, face.seed) : []), [card, face.seed]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // The editor handles its own keys (Esc cancels the edit, not the review).
      if (editing) return;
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
      if (!face.revealed) {
        if (card.kind === 'mcq') {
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
        rate(revealMeta?.inferred ?? suggestedRating(card, face, typeCloze));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [card, editing, exitReview, face, mcqOptions, openSource, rate, reveal, revealMeta?.inferred, startEdit, toggleOption, typeCloze, undo]);

  const queue = card ? session.queueOf(card.id) : null;
  const suggested = card && face.revealed ? (revealMeta?.inferred ?? suggestedRating(card, face, typeCloze)) : null;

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
                <span className="srs-kind">{card.kind === 'mcq' ? 'multiple choice' : card.kind}</span>
                <button type="button" className="srs-edit" aria-label={copied ? 'Copied card text' : 'Copy card text'} title={copied ? 'Copied' : 'Copy card text'} onClick={() => void copyCard()}>
                  {copied ? <CheckIcon width={13} height={13} /> : <CopyIcon width={13} height={13} />}
                </button>
                {editable && !editing ? (
                  <button type="button" className="srs-edit" aria-label="Edit card (E)" title="Edit card (E)" onClick={startEdit}>
                    <Pencil1Icon width={13} height={13} />
                  </button>
                ) : null}
              </span>
            </div>
            {editing ? (
              <CardEditor card={card} question={editing.question} onSave={saveEdit} onDelete={deleteCard} onCancel={() => setEditing(null)} />
            ) : (
              <CardFace
                card={card}
                state={face}
                typeCloze={typeCloze}
                onToggleOption={toggleOption}
                onTyped={(typed) => {
                  if (typed.length < face.typed.length) changesRef.current += 1;
                  setFace((current) => ({ ...current, typed }));
                }}
                onSubmit={() => (face.revealed ? rate(suggested ?? suggestedRating(card, face, typeCloze)) : reveal())}
              />
            )}
          </article>

          {editing ? null : (
            <>
              <footer className="srs-actions">
                {!face.revealed ? (
                  oneClickMcq ? (
                    <span className="srs-muted srs-auto-prompt">Pick an answer — checks automatically</span>
                  ) : (
                    <Button size="3" highContrast className="srs-reveal" disabled={card.kind === 'mcq' && face.selected.length === 0} onClick={() => reveal()}>
                      {card.kind === 'mcq' ? 'Check' : 'Show answer'}
                      <kbd>Space</kbd>
                    </Button>
                  )
                ) : (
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
                )}
              </footer>
              <p className="srs-hints">
                {face.revealed
                  ? revealMeta?.autoAdvancing && suggested
                    ? `Auto-advancing (${RATING_LABEL[suggested]}) · Space next · 1–4 override · `
                    : 'Space picks the highlighted rating · 1–4 override · '
                  : oneClickMcq
                    ? 'Click or press A–D to answer · '
                    : ''}
                U undo · {editable ? 'E edit · ' : ''}O open note · Esc exit
              </p>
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
