import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AiClient } from '../ai/AiClient';
import { attemptResult, buildQuizAttempt, QuizHistoryStore, type QuizAttempt } from './history';
import { QuizAttempts } from './QuizAttempts';
import { QuizGradeView } from './QuizGradeView';
import { QuizResult } from './QuizResult';
import { loadRemoteProgress, MAX_PROGRESS_FILE_CHARS, syncProgress, type ProgressRemote } from './progressSync';
import type { GradeReport, QuizDocument, QuizResponse } from './types';

/**
 * The graded result shown right after a quiz and the same attempt reopened
 * from "Past attempts" must be the same view, built from the same data.
 */

const memory = new Map<string, string>();
globalThis.localStorage ??= {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, value),
  removeItem: (key: string) => void memory.delete(key),
  clear: () => memory.clear(),
  key: () => null,
  length: 0,
} as Storage;

const PATH = 'Stats/Quiz Probability.md';
const SEED = `${PATH}:1700000000000:abc123`;
const client = {} as AiClient;

const quiz: QuizDocument = {
  title: 'Probability',
  rubric: 'Grade fairly.',
  questions: [
    {
      id: 'q-1',
      type: 'mcq',
      prompt: 'What is the capital of Idaho?',
      options: [
        { id: 'a', text: 'Seattle', correct: false },
        { id: 'b', text: 'Boise', correct: true },
        { id: 'c', text: 'Portland', correct: false },
      ],
    },
    { id: 'q-2', type: 'cloze', prompt: 'Two plus two is {{four}}.' },
    { id: 'q-3', type: 'open', prompt: 'Why does variance shrink with n?', answer: 'Averaging cancels noise.' },
  ],
} as QuizDocument;

const responses: Record<string, QuizResponse> = {
  'q-1': { questionId: 'q-1', type: 'mcq', selectedIds: ['a'] },
  'q-2': { questionId: 'q-2', type: 'cloze', fills: ['four'] },
  'q-3': { questionId: 'q-3', type: 'open', text: 'More data.' },
} as Record<string, QuizResponse>;

const report: GradeReport = {
  score: 1.5,
  maxScore: 3,
  percent: 50,
  feedback: 'Solid start; revisit geography.',
  stubbed: false,
  perQuestion: [
    { questionId: 'q-1', score: 0, maxScore: 1, feedback: 'Seattle is in Washington.', correctAnswer: 'Boise' },
    { questionId: 'q-2', score: 1, maxScore: 1, feedback: 'Correct.' },
    {
      questionId: 'q-3',
      score: 0.5,
      maxScore: 1,
      feedback: 'Partly there.',
      missing: ['Averaging cancels independent noise'],
      probe: { question: 'Why would more data help?', answer: 'It averages out.' },
    },
  ],
};

const attempt = () => buildQuizAttempt(quiz, report, PATH, 1, 2, SEED, responses);

function historyWith(saved: QuizAttempt): QuizHistoryStore {
  const store = new QuizHistoryStore(`test-${Math.random()}`);
  store.add(saved);
  return store;
}

describe('a saved quiz attempt', () => {
  it('keeps everything the graded view shows', () => {
    const result = attemptResult(attempt());

    expect(result).toEqual({ quiz, responses, report, sessionSeed: SEED });
  });

  it('has no graded view when it was saved before answers were kept', () => {
    const legacy: QuizAttempt = { ...attempt(), review: undefined };

    expect(attemptResult(legacy)).toBeNull();
  });
});

describe('graded result and past attempt', () => {
  const result = renderToStaticMarkup(
    <QuizResult report={report} quiz={quiz} responses={responses} sessionSeed={SEED} client={client} />,
  );

  it('shows the result right after the quiz', () => {
    const html = renderToStaticMarkup(
      <QuizGradeView report={report} quiz={quiz} responses={responses} sessionSeed={SEED} client={client} onRetake={() => {}} />,
    );

    expect(html).toContain(result);
  });

  it('shows the exact same result when the attempt is reopened from past attempts', () => {
    const html = renderToStaticMarkup(<QuizAttempts store={historyWith(attempt())} quizPath={PATH} client={client} />);

    expect(html).toContain(result);
  });

  it('shows the same Add to flashcards actions in both places', () => {
    const add = { onAddQuestionToFlashcards: () => true, isQuestionInFlashcards: () => false };
    const graded = renderToStaticMarkup(
      <QuizGradeView report={report} quiz={quiz} responses={responses} sessionSeed={SEED} client={client} onRetake={() => {}} {...add} />,
    );
    const past = renderToStaticMarkup(<QuizAttempts store={historyWith(attempt())} quizPath={PATH} client={client} {...add} />);

    const count = (html: string) => html.match(/Add to flashcards\?/g)?.length ?? 0;
    expect(count(past)).toBe(count(graded));
    expect(count(past)).toBeGreaterThan(0);
  });
});

describe('trimming saved attempts to fit storage', () => {
  it('drops the saved graded view along with answer details from the oldest attempts', async () => {
    const data = new Map<string, string>();
    const remote: ProgressRemote = {
      readData: async (key) => data.get(key) ?? null,
      writeData: async (key, text) => {
        if (text.length > MAX_PROGRESS_FILE_CHARS) throw new Error('too large');
        data.set(key, text);
      },
    };
    const bulky = 'x'.repeat(20_000);
    const heavy = { ...quiz, rubric: bulky };
    const attempts = Array.from({ length: 60 }, (_, i) =>
      buildQuizAttempt(heavy, report, PATH, 1, Date.UTC(2026, 10, 1, 12) + i * 60_000, `seed-${i}`, responses),
    );

    await syncProgress(remote, { attempts, days: [], recent: [] });
    const stored = await loadRemoteProgress(remote);

    expect(stored.attempts).toHaveLength(60);
    expect(stored.attempts[0].review).toBeUndefined();
    expect(stored.attempts.at(-1)?.review).toBeDefined();
  });
});
