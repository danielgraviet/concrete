import { describe, expect, it } from 'vitest';
import { cardWordCount, expectedLatencyMs, inferRating, updateCardMetrics } from './autoRate';
import { State } from './scheduler';
import type { BasicCard, ClozeCard, McqCard } from './types';

const basicCard: BasicCard = {
  kind: 'basic',
  id: 'b1',
  front: 'What does TCP guarantee?',
  back: 'Ordered reliable delivery',
  source: { path: 'Net.md', line: 0, origin: 'note' },
};

const shortMcq: McqCard = {
  kind: 'mcq',
  id: 'm1',
  question: {
    id: 'q1',
    type: 'mcq',
    prompt: 'Which protocol is connectionless?',
    options: [
      { id: 'a', text: 'TCP', correct: false },
      { id: 'b', text: 'UDP', correct: true },
      { id: 'c', text: 'TLS', correct: false },
      { id: 'd', text: 'HTTP/2', correct: false },
    ],
  },
  source: { path: 'Quiz Net.md', line: 0, origin: 'quiz' },
};

const longCodeMcq: McqCard = {
  kind: 'mcq',
  id: 'm2',
  question: {
    id: 'q2',
    type: 'mcq',
    prompt:
      'What does the following function return when called with an empty list and an accumulator?\n```ts\nfunction fold(xs: number[], acc: number) {\n  return xs.reduce((a, b) => a + b, acc);\n}\n```',
    options: [
      { id: 'a', text: 'The initial accumulator value unchanged', correct: true },
      { id: 'b', text: 'Undefined because the array has zero items', correct: false },
      { id: 'c', text: 'Zero regardless of the accumulator argument', correct: false },
      { id: 'd', text: 'A runtime TypeError on empty array reduction', correct: false },
    ],
  },
  source: { path: 'Quiz TS.md', line: 0, origin: 'quiz' },
};

const clozeCard: ClozeCard = {
  kind: 'cloze',
  id: 'c1',
  text: 'The {{c1::mitochondria}} generates ATP for the cell.',
  group: '1',
  source: { path: 'Bio.md', line: 0, origin: 'note' },
};

describe('cardWordCount & expectedLatencyMs', () => {
  it('scales expected latency with word count, MCQ options, and code blocks', () => {
    expect(cardWordCount(basicCard)).toBe(4);
    expect(cardWordCount(clozeCard)).toBe(7);
    expect(expectedLatencyMs(shortMcq)).toBeGreaterThan(expectedLatencyMs(basicCard));
    expect(expectedLatencyMs(longCodeMcq)).toBeGreaterThan(expectedLatencyMs(shortMcq));
  });
});

describe('inferRating', () => {
  it('returns again whenever the answer is wrong', () => {
    expect(inferRating({ card: shortMcq, correct: false, latencyMs: 500 })).toBe('again');
  });

  it('infers easy, good, and hard from reading-normalized latency', () => {
    const expected = expectedLatencyMs(shortMcq);
    expect(inferRating({ card: shortMcq, correct: true, latencyMs: expected * 0.4 })).toBe('easy');
    expect(inferRating({ card: shortMcq, correct: true, latencyMs: expected })).toBe('good');
    expect(inferRating({ card: shortMcq, correct: true, latencyMs: expected * 2.4 })).toBe('hard');
  });

  it('caps rating at hard when the learner peeked at the note', () => {
    expect(inferRating({ card: shortMcq, correct: true, latencyMs: 400, peeked: true })).toBe('hard');
  });

  it('dampens rating when the learner edited or switched answers, and during relearning', () => {
    const expected = expectedLatencyMs(shortMcq);
    expect(inferRating({ card: shortMcq, correct: true, latencyMs: expected * 0.4, changes: 1 })).toBe('good');
    expect(inferRating({ card: shortMcq, correct: true, latencyMs: expected, changes: 3 })).toBe('hard');
    expect(
      inferRating({
        card: shortMcq,
        correct: true,
        latencyMs: expected * 0.4,
        sched: {
          due: 0,
          stability: 1,
          difficulty: 5,
          elapsed_days: 0,
          scheduled_days: 0,
          learning_steps: 0,
          reps: 2,
          lapses: 1,
          state: State.Relearning,
        },
      }),
    ).toBe('good');
  });
});

describe('updateCardMetrics', () => {
  it('accumulates EMA latency, best latency on pass, accuracy, and overrides', () => {
    const first = updateCardMetrics(undefined, 'good', {
      latencyMs: 2000,
      wallMs: 2100,
      wordCount: 10,
      correct: true,
      inferred: 'good',
      overridden: false,
    });
    expect(first).toEqual({
      lastLatencyMs: 2000,
      emaLatencyMs: 2000,
      bestLatencyMs: 2000,
      timedReviews: 1,
      attempts: 1,
      correct: 1,
    });

    const second = updateCardMetrics(first, 'again', {
      latencyMs: 5000,
      wallMs: 5500,
      wordCount: 10,
      correct: false,
      inferred: 'again',
      overridden: false,
    });
    expect(second).toEqual({
      lastLatencyMs: 5000,
      emaLatencyMs: 2900,
      bestLatencyMs: 2000,
      timedReviews: 2,
      attempts: 2,
      correct: 1,
    });

    const third = updateCardMetrics(second, 'easy', {
      latencyMs: 1000,
      wallMs: 1000,
      wordCount: 10,
      correct: true,
      inferred: 'good',
      overridden: true,
    });
    expect(third).toEqual({
      lastLatencyMs: 1000,
      emaLatencyMs: 2330,
      bestLatencyMs: 1000,
      timedReviews: 3,
      attempts: 3,
      correct: 2,
      overrides: 1,
    });
  });
});
