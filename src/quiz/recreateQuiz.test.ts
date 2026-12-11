import { describe, expect, it } from 'vitest';
import { quizDocumentToMarkdown } from './guardrails';
import { parseQuizMarkdown } from './parseQuizMarkdown';
import { presentQuiz } from './present';
import { verifyRecreatedQuiz } from './recreateQuiz';

const source = `[p. 1]
1. A survey of 150 people gave these results:
Yes 90
No 60
How many said yes?
(A) 60
(B) 90

[p. 2]
2. How many were surveyed?
(A) 150
(B) 100

Answer key
1. B
2. A`;

const markdown = `# Quiz Survey

## Q1 · mcq

A survey of 150 people gave these results: Yes 90 No 60 How many said yes?

- [ ] 60
- [x] 90

## Q2 · mcq

How many were surveyed?

- [x] 150
- [ ] 100`;

describe('verifyRecreatedQuiz', () => {
  it('restores source line breaks and preserves choice order through saving and taking', () => {
    const verified = verifyRecreatedQuiz(parseQuizMarkdown(markdown), [source]);
    const saved = parseQuizMarkdown(quizDocumentToMarkdown(verified));
    expect(saved.preserveOrder).toBe(true);
    expect(saved.questions[0].prompt).toContain('Yes 90\nNo 60');
    expect(presentQuiz(saved, 'test')[0]).toMatchObject({
      options: [{ text: '60', letter: 'A' }, { text: '90', letter: 'B' }],
    });
  });

  it.each([
    [markdown.replace('150 people', '160 people'), /wording/],
    [markdown.replace('- [ ] 100', '- [ ] 10'), /answer choice 2/],
    [markdown.replace('- [ ] 60\n- [x] 90', '- [x] 90\n- [ ] 60'), /answer choice 1/],
    [markdown.replace('- [ ] 60\n- [x] 90', '- [x] 60\n- [ ] 90'), /supplied answer key/],
    [markdown.split('## Q2')[0], /2 numbered source questions/],
  ])('rejects a mismatch before saving', (modelText, reason) => {
    expect(() => verifyRecreatedQuiz(parseQuizMarkdown(modelText), [source])).toThrow(reason);
  });
});
