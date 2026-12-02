import { useEffect, useState } from 'react';
import type { AiClient } from '../ai/AiClient';
import { attemptResult, type QuestionAttempt, type QuizAttempt, type QuizHistoryStore } from './history';
import { QuizFlashcardAction } from './QuizFlashcardAction';
import { QuizMarkdown } from './QuizMarkdown';
import { QuizResult } from './QuizResult';

type Props = {
  store: QuizHistoryStore;
  quizPath: string;
  /** Id of the attempt on screen right now, labelled "This attempt". */
  currentId?: string;
  client?: AiClient;
  canSubmitAiGrade?: boolean;
  onSubmitAiGrade?: (attemptId: string) => Promise<void>;
  onAddQuestionToFlashcards?: (questionId: string) => boolean;
  isQuestionInFlashcards?: (questionId: string) => boolean;
};

type FlashcardProps = Pick<Props, 'onAddQuestionToFlashcards' | 'isQuestionInFlashcards'>;
type RowProps = FlashcardProps & Pick<Props, 'client'>;

const dateFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

function formatScore(score: number): string {
  return score.toFixed(score % 1 ? 1 : 0);
}

function gradeClass(score: number, maxScore: number): string {
  if (score >= maxScore) return 'right';
  return score > 0 ? 'partial' : 'wrong';
}

/** Earlier attempts at this quiz: score per attempt, then answers and feedback on demand. */
export function QuizAttempts({ store, quizPath, currentId, client, canSubmitAiGrade = false, onSubmitAiGrade, onAddQuestionToFlashcards, isQuestionInFlashcards }: Props) {
  const [, refresh] = useState(0);
  useEffect(() => store.subscribe(() => refresh((n) => n + 1)), [store]);

  const attempts = store.forQuiz(quizPath);
  if (attempts.length === 0) return null;

  const best = Math.max(...attempts.map((a) => a.percent));
  const times = attempts.length === 1 ? 'once' : `${attempts.length} times`;

  return (
    <details className="quiz-attempts">
      <summary>
        <span className="quiz-attempts-title">Past attempts</span>
        <span className="quiz-muted">
          Taken {times} · best {best}% · last {attempts[0].percent}%
        </span>
      </summary>
      <ol className="quiz-attempts-list">
        {attempts.map((attempt, index) => (
          <AttemptRow
            key={attempt.id}
            attempt={attempt}
            number={attempts.length - index}
            isCurrent={attempt.id === currentId}
            canSubmitAiGrade={canSubmitAiGrade}
            onSubmitAiGrade={onSubmitAiGrade}
            client={client}
            onAddQuestionToFlashcards={onAddQuestionToFlashcards}
            isQuestionInFlashcards={isQuestionInFlashcards}
          />
        ))}
      </ol>
    </details>
  );
}

function AttemptRow({ attempt, number, isCurrent, canSubmitAiGrade, onSubmitAiGrade, client, ...flashcards }: {
  attempt: QuizAttempt;
  number: number;
  isCurrent: boolean;
  canSubmitAiGrade: boolean;
  onSubmitAiGrade?: (attemptId: string) => Promise<void>;
} & RowProps) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const result = attemptResult(attempt);
  const hasDetails = attempt.perQuestion.some((q) => q.prompt !== undefined);
  return (
    <li>
      <details className="quiz-attempt">
        <summary>
          <span className="quiz-attempt-name">
            Attempt {number}
            {isCurrent ? <em> · this attempt</em> : null}
          </span>
          <span className="quiz-muted">{dateFormat.format(attempt.completedAt)}</span>
          <span className={`quiz-attempt-score ${gradeClass(attempt.score, attempt.maxScore)}`}>
            {attempt.percent}%
            <small> {formatScore(attempt.score)}/{attempt.maxScore}</small>
          </span>
        </summary>
        {attempt.pendingAiGrade ? (
          <div className="quiz-attempt-field">
            <span>AI grading pending</span>
            {canSubmitAiGrade && onSubmitAiGrade ? (
              <button type="button" className="quiz-btn" disabled={submitting} onClick={() => {
                setSubmitting(true);
                setError(null);
                void onSubmitAiGrade(attempt.id).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'AI grading failed')).finally(() => setSubmitting(false));
              }}>{submitting ? 'Submitting…' : 'Submit saved answers for AI grading'}</button>
            ) : <p className="quiz-muted">Reconnect to the internet and select a live AI provider to submit these saved answers.</p>}
            {error ? <p className="quiz-error">{error}</p> : null}
          </div>
        ) : null}
        {result ? (
          // The same view as right after the quiz.
          <div className="quiz-grade quiz-attempt-result">
            <QuizResult {...result} client={client} {...flashcards} />
          </div>
        ) : hasDetails ? (
          <ol className="quiz-attempt-questions">
            {attempt.perQuestion.map((q, index) => (
              <AttemptQuestion key={q.questionId} item={q} index={index} {...flashcards} />
            ))}
          </ol>
        ) : (
          <p className="quiz-muted">Answers weren't saved for this attempt — only the score.</p>
        )}
      </details>
    </li>
  );
}

function AttemptQuestion({ item, index, onAddQuestionToFlashcards, isQuestionInFlashcards }: { item: QuestionAttempt; index: number } & FlashcardProps) {
  return (
    <li className={`quiz-attempt-q ${gradeClass(item.score, item.maxScore)}`}>
      <div className="quiz-attempt-q-head">
        <span>Q{index + 1}</span>
        <span>{formatScore(item.score)}/{item.maxScore}</span>
      </div>
      {item.prompt ? (
        <div className="quiz-md quiz-attempt-prompt"><QuizMarkdown>{item.prompt}</QuizMarkdown></div>
      ) : null}
      <div className="quiz-attempt-field">
        <span>Your answer</span>
        {item.answer ? <p className="quiz-attempt-answer">{item.answer}</p> : <p className="quiz-muted">(left blank)</p>}
      </div>
      {item.feedback ? (
        <div className="quiz-attempt-field quiz-md">
          <span>Feedback</span>
          <QuizMarkdown>{item.feedback}</QuizMarkdown>
        </div>
      ) : null}
      {item.correctAnswer ? (
        <div className="quiz-attempt-field quiz-md">
          <span>Correct answer</span>
          <QuizMarkdown inline>{item.correctAnswer}</QuizMarkdown>
        </div>
      ) : null}
      {onAddQuestionToFlashcards && item.score < item.maxScore ? (
        <QuizFlashcardAction questionId={item.questionId} onAdd={onAddQuestionToFlashcards} isAdded={isQuestionInFlashcards} />
      ) : null}
    </li>
  );
}
