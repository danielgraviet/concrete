import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QuizAttempts } from './QuizAttempts';
import { QuizHistoryStore, type QuizAttempt } from './history';

const PATH = 'Stats/Quiz Probability.md';

// History keeps answer details only when it can save them.
const memory = new Map<string, string>();
globalThis.localStorage ??= {
  getItem: (key: string) => memory.get(key) ?? null,
  setItem: (key: string, value: string) => void memory.set(key, value),
  removeItem: (key: string) => void memory.delete(key),
  clear: () => memory.clear(),
  key: () => null,
  length: 0,
} as Storage;

function storeWith(perQuestion: QuizAttempt['perQuestion']): QuizHistoryStore {
  const store = new QuizHistoryStore(`test-${Math.random()}`);
  store.add({
    id: 'a1',
    quizPath: PATH,
    quizTitle: 'Probability',
    sourcePaths: [],
    startedAt: 1,
    completedAt: 2,
    score: 1,
    maxScore: 2,
    percent: 50,
    questionCount: 2,
    perQuestion,
    stubbed: false,
  });
  return store;
}

const missedAndRight: QuizAttempt['perQuestion'] = [
  { questionId: 'q-1', score: 0, maxScore: 1, correct: false, prompt: 'What is P(A)?', answer: 'Wrong' },
  { questionId: 'q-2', score: 1, maxScore: 1, correct: true, prompt: 'What is P(B)?', answer: 'Right' },
];

describe('QuizAttempts', () => {
  it('offers Add to flashcards on missed questions in past attempts', () => {
    const html = renderToStaticMarkup(
      <QuizAttempts
        store={storeWith(missedAndRight)}
        quizPath={PATH}
        onAddQuestionToFlashcards={() => true}
        isQuestionInFlashcards={() => false}
      />,
    );

    expect(html.match(/Add to flashcards\?/g)?.length).toBe(1);
  });

  it('shows a missed question already in flashcards as added', () => {
    const html = renderToStaticMarkup(
      <QuizAttempts
        store={storeWith(missedAndRight)}
        quizPath={PATH}
        onAddQuestionToFlashcards={() => true}
        isQuestionInFlashcards={(id) => id === 'q-1'}
      />,
    );

    expect(html).toContain('Added to flashcards');
  });

  it('offers no flashcard action when the quiz cannot add cards', () => {
    const html = renderToStaticMarkup(<QuizAttempts store={storeWith(missedAndRight)} quizPath={PATH} />);

    expect(html).not.toContain('Add to flashcards?');
  });
});
