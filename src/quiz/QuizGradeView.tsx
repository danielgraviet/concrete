import { useLayoutEffect, useRef, useState } from 'react';
import type { AiClient } from '../ai/AiClient';
import { QuizResult } from './QuizResult';
import type { GradeReport, QuizDocument, QuizResponse } from './types';

type Props = {
  report: GradeReport;
  quiz: QuizDocument;
  responses: Record<string, QuizResponse>;
  /** Same seed used while taking, so choice order matches what they saw. */
  sessionSeed: string;
  client: AiClient;
  onRetake: () => void;
  onEdit?: () => void;
  hasDeferredAiGrade?: boolean;
  canSubmitAiGrade?: boolean;
  onSubmitAiGrade?: () => Promise<void>;
  onAddQuestionToFlashcards?: (questionId: string) => boolean;
  isQuestionInFlashcards?: (questionId: string) => boolean;
};

export function QuizGradeView({ report, quiz, responses, sessionSeed, client, onRetake, onEdit, hasDeferredAiGrade = false, canSubmitAiGrade = false, onSubmitAiGrade, onAddQuestionToFlashcards, isQuestionInFlashcards }: Props) {
  const [submittingAiGrade, setSubmittingAiGrade] = useState(false);
  const [aiGradeError, setAiGradeError] = useState<string | null>(null);
  const scoreSummaryRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      const summary = scoreSummaryRef.current;
      const page = summary?.closest<HTMLElement>('.editor-wrap');
      if (page) page.scrollTop = 0;
      else summary?.scrollIntoView({ block: 'start' });
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <div className="quiz-grade">
      <div ref={scoreSummaryRef}>
        <QuizResult report={report} quiz={quiz} responses={responses} sessionSeed={sessionSeed} client={client}
          onAddQuestionToFlashcards={onAddQuestionToFlashcards} isQuestionInFlashcards={isQuestionInFlashcards} />
      </div>
      {hasDeferredAiGrade ? (
        <div className="quiz-grade-summary">
          <div>
            <strong>Written and code answers saved</strong>
            <p className="quiz-muted">They are stored with this attempt. Reconnect to the internet and submit them when you want AI feedback.</p>
            {aiGradeError ? <p className="quiz-error">{aiGradeError}</p> : null}
            {canSubmitAiGrade ? (
              <button type="button" className="quiz-btn primary" disabled={submittingAiGrade} onClick={() => {
                if (!onSubmitAiGrade) return;
                setSubmittingAiGrade(true);
                setAiGradeError(null);
                void onSubmitAiGrade().catch((error: unknown) => setAiGradeError(error instanceof Error ? error.message : 'AI grading failed')).finally(() => setSubmittingAiGrade(false));
              }}>
                {submittingAiGrade ? 'Submitting…' : 'Submit saved answers for AI grading'}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="quiz-actions">
        <button type="button" className="quiz-btn primary" onClick={onRetake}>
          Retake
        </button>
        {onEdit ? (
          <button type="button" className="quiz-btn" onClick={onEdit}>
            Edit quiz
          </button>
        ) : null}
      </div>
    </div>
  );
}
