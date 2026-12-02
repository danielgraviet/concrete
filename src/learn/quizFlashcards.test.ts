import { describe, expect, it } from 'vitest';
import { CardIndex } from './CardIndex';
import { ReviewStateStore } from './ReviewStateStore';

const quiz = (title: string, prompts: string[]) => `---
type: quiz
---

# ${title}

${prompts
  .map(
    (prompt, i) => `## Q${i + 1} · mcq

${prompt}

- [ ] Wrong
- [x] Right
`,
  )
  .join('\n')}`;

const ORIGINAL = 'Stats/Quiz Probability.md';
// Sorts before ORIGINAL, so its copy of a shared question keeps the bare card id.
const COPY = 'Stats/Quiz 2: Probability.md';

function memoryStore(): ReviewStateStore {
  const files = new Map<string, string>();
  return new ReviewStateStore('vault', {
    read: async (name) => files.get(name) ?? null,
    write: async (name, content) => {
      files.set(name, content);
    },
    append: async () => {},
  });
}

describe('adding a quiz question to flashcards', () => {
  it('finds the card the review queue uses, even when another quiz has the same question', () => {
    const index = new CardIndex();
    index.replaceAll([
      [ORIGINAL, quiz('Probability', ['What is P(A)?', 'What is P(B)?'])],
      [COPY, quiz('Probability 2', ['What is P(A)?'])],
    ]);

    const card = index.quizCard(ORIGINAL, 'q-1');

    expect(card?.source.path).toBe(ORIGINAL);
    expect(index.all().some((c) => c.id === card?.id && c.source.path === ORIGINAL)).toBe(true);
  });

  it('puts the missed question from this quiz into review, not its twin in another quiz', async () => {
    const index = new CardIndex();
    index.replaceAll([
      [ORIGINAL, quiz('Probability', ['What is P(A)?', 'What is P(B)?'])],
      [COPY, quiz('Probability 2', ['What is P(A)?'])],
    ]);
    const store = memoryStore();
    await store.load();

    store.enroll([index.quizCard(ORIGINAL, 'q-1')!], Date.now());

    const active = index.all().filter((c) => store.isActive(c));
    expect(active.map((c) => c.source.path)).toEqual([ORIGINAL]);
  });

  it('finds the card for a question the index has not seen yet once the quiz is indexed', () => {
    const index = new CardIndex();
    index.replaceAll([]);

    index.update(ORIGINAL, quiz('Probability', ['What is P(A)?']));

    expect(index.quizCard(ORIGINAL, 'q-1')?.source.path).toBe(ORIGINAL);
  });

  it('has no card for a question id the quiz does not have', () => {
    const index = new CardIndex();
    index.replaceAll([[ORIGINAL, quiz('Probability', ['What is P(A)?'])]]);

    expect(index.quizCard(ORIGINAL, 'q-9')).toBeUndefined();
    expect(index.quizCard('Stats/Quiz Missing.md', 'q-1')).toBeUndefined();
  });
});
