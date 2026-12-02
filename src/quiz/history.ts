import type { GradeReport, QuizDocument, QuizQuestion, QuizResponse } from './types';

export type QuestionAttempt = {
  questionId: string;
  score: number;
  maxScore: number;
  correct: boolean;
  /** Question type / code kind, for tracking weak spots by skill. */
  type?: string;
  kind?: string;
  /** What was asked and answered, so past attempts can be reviewed. Missing on older attempts. */
  prompt?: string;
  answer?: string;
  /** Reference answer for open questions, used to evaluate grading calibration. */
  referenceAnswer?: string;
  feedback?: string;
  correctAnswer?: string;
  missing?: string[];
  /** The follow-up probe and the student's reply, when grading asked one. */
  probe?: { question: string; answer: string };
};

export type QuizAttempt = {
  id: string;
  quizPath: string;
  quizTitle: string;
  sourcePaths: string[];
  startedAt: number;
  completedAt: number;
  score: number;
  maxScore: number;
  percent: number;
  questionCount: number;
  perQuestion: QuestionAttempt[];
  stubbed: boolean;
  /** Quiz material and answers saved for an explicit later AI grading request. */
  pendingAiGrade?: { quiz: QuizDocument; responses: Record<string, QuizResponse> };
  /**
   * The quiz as taken and the answers given, so the attempt can be shown again
   * in the same graded view as right after the quiz. Missing on older attempts,
   * and dropped with the answer details when storage runs short.
   */
  review?: { quiz: QuizDocument; responses: Record<string, QuizResponse>; feedback: string };
};

export type QuizHistoryFile = { version: 1; attempts: QuizAttempt[] };

export function buildQuizAttempt(
  quiz: QuizDocument,
  report: GradeReport,
  quizPath: string,
  startedAt: number,
  completedAt: number,
  id: string,
  responses: Record<string, QuizResponse> = {},
  pendingAiGrade?: QuizAttempt['pendingAiGrade'],
): QuizAttempt {
  return {
    id, quizPath, quizTitle: quiz.title,
    sourcePaths: quiz.source ? [quiz.source] : [],
    startedAt, completedAt, score: report.score, maxScore: report.maxScore,
    percent: report.percent, questionCount: quiz.questions.length,
    perQuestion: report.perQuestion.map((q) => {
      const question = quiz.questions.find((item) => item.id === q.questionId);
      return {
        questionId: q.questionId, score: q.score, maxScore: q.maxScore,
        correct: q.score >= q.maxScore,
        type: question?.type,
        ...(question?.type === 'code' ? { kind: question.kind } : {}),
        ...(question ? { prompt: promptText(question), answer: answerText(question, responses[q.questionId]) } : {}),
        ...(question?.type === 'open' ? { referenceAnswer: question.answer } : {}),
        feedback: q.feedback,
        ...(q.correctAnswer ? { correctAnswer: q.correctAnswer } : {}),
        ...(q.missing?.length ? { missing: q.missing } : {}),
        ...(q.probe ? { probe: q.probe } : {}),
      };
    }),
    stubbed: report.stubbed,
    ...(pendingAiGrade ? { pendingAiGrade } : {}),
    review: { quiz, responses, feedback: report.feedback },
  };
}

/** What the graded view needs to show a saved attempt, or null when it wasn't kept. */
export function attemptResult(attempt: QuizAttempt): {
  quiz: QuizDocument;
  responses: Record<string, QuizResponse>;
  report: GradeReport;
  sessionSeed: string;
} | null {
  if (!attempt.review) return null;
  const { quiz, responses, feedback } = attempt.review;
  return {
    quiz,
    responses,
    sessionSeed: attempt.id,
    report: {
      score: attempt.score,
      maxScore: attempt.maxScore,
      percent: attempt.percent,
      feedback,
      stubbed: attempt.stubbed,
      perQuestion: attempt.perQuestion.map((q) => ({
        questionId: q.questionId,
        score: q.score,
        maxScore: q.maxScore,
        feedback: q.feedback ?? '',
        ...(q.correctAnswer ? { correctAnswer: q.correctAnswer } : {}),
        ...(q.missing?.length ? { missing: q.missing } : {}),
        ...(q.probe ? { probe: q.probe } : {}),
      })),
    },
  };
}

/** True while an attempt still has its answers (not trimmed down to scores). */
export function hasAttemptDetails(attempt: QuizAttempt): boolean {
  return Boolean(attempt.review) || attempt.perQuestion.some((q) => q.prompt !== undefined);
}

/** Keep only the scores of an attempt, to save space. */
export function trimAttemptDetails(attempt: QuizAttempt): QuizAttempt {
  const { review: _review, ...rest } = attempt;
  return {
    ...rest,
    perQuestion: attempt.perQuestion.map(({ questionId, score, maxScore, correct, type, kind }) => ({
      questionId,
      score,
      maxScore,
      correct,
      ...(type !== undefined ? { type } : {}),
      ...(kind !== undefined ? { kind } : {}),
    })),
  };
}

/** Question prompt as plain text; cloze blanks become underscores. */
function promptText(question: QuizQuestion): string {
  return question.type === 'cloze' ? question.prompt.replace(/\{\{[^}]+\}\}/g, '_____') : question.prompt;
}

/** The student's answer as readable text ('' when left blank). */
export function answerText(question: QuizQuestion, response: QuizResponse | undefined): string {
  if (!response) return '';
  if (response.type === 'mcq') {
    if (question.type !== 'mcq') return '';
    return question.options
      .filter((option) => response.selectedIds.includes(option.id))
      .map((option) => option.text)
      .join(', ');
  }
  if (response.type === 'cloze') return response.fills.some((fill) => fill.trim()) ? response.fills.join(' · ') : '';
  return response.text.trim();
}

export class QuizHistoryStore {
  private attempts: QuizAttempt[] = [];
  private readonly key: string;
  /** Same scope key used for in-progress quiz drafts. */
  readonly vaultRoot: string;

  constructor(vaultRoot = '') {
    this.vaultRoot = vaultRoot || '__default__';
    this.key = `mv:quiz-history:${this.vaultRoot}`;
    this.load();
  }

  /** Attempts at one quiz, newest first. */
  forQuiz(quizPath: string): QuizAttempt[] { return this.getAll().filter((attempt) => attempt.quizPath === quizPath); }
  getAll(): QuizAttempt[] { return [...this.attempts].sort((a, b) => b.completedAt - a.completedAt); }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  add(attempt: QuizAttempt): void {
    if (this.attempts.some((item) => item.id === attempt.id)) return;
    this.attempts.push(attempt);
    this.persist();
    for (const listener of this.listeners) listener();
  }

  replace(attempt: QuizAttempt): void {
    const index = this.attempts.findIndex((item) => item.id === attempt.id);
    if (index < 0) this.attempts.push(attempt);
    else this.attempts[index] = attempt;
    this.persist();
    for (const listener of this.listeners) listener();
  }

  /**
   * Adopt synced attempts (already merged with this store's own). Notifies
   * only when something actually changed.
   */
  mergeAttempts(attempts: QuizAttempt[]): void {
    const before = JSON.stringify(this.getAll());
    const byId = new Map(this.attempts.map((attempt) => [attempt.id, attempt] as const));
    for (const attempt of attempts) byId.set(attempt.id, attempt);
    const next = [...byId.values()];
    if (JSON.stringify([...next].sort((a, b) => b.completedAt - a.completedAt)) === before) return;
    this.attempts = next;
    this.persist();
    for (const listener of this.listeners) listener();
  }

  private listeners = new Set<() => void>();

  private load(): void {
    try {
      const parsed = JSON.parse(localStorage.getItem(this.key) || '') as QuizHistoryFile;
      this.attempts = parsed.version === 1 && Array.isArray(parsed.attempts) ? parsed.attempts : [];
    } catch { this.attempts = []; }
  }

  private persist(): void {
    // Answer details are the bulky part. If storage is full, drop them from the
    // oldest attempts (scores stay) rather than failing to save anything.
    for (;;) {
      try {
        localStorage.setItem(this.key, JSON.stringify({ version: 1, attempts: this.attempts } satisfies QuizHistoryFile));
        return;
      } catch {
        const detailed = this.attempts
          .filter(hasAttemptDetails)
          .sort((a, b) => a.completedAt - b.completedAt);
        if (detailed.length === 0) return; // storage is optional
        const trim = new Set(detailed.slice(0, Math.ceil(detailed.length / 2)));
        this.attempts = this.attempts.map((attempt) => (trim.has(attempt) ? trimAttemptDetails(attempt) : attempt));
      }
    }
  }
}
