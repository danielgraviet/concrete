import { describe, expect, it } from 'vitest';
import { quizDocumentToMarkdown } from './guardrails';
import { parseQuizMarkdown } from './parseQuizMarkdown';
import { presentQuiz } from './present';
import { preparePdfRecreation, verifyRecreatedQuiz } from './recreateQuiz';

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

  it('checks retained PDF question counts and answer keys across an omission', () => {
    const pdf = source
      .replace('2. How many', '2. Which diagram matches?\n(A)\n(B) Triangle\n\n3. How many')
      .replace('2. A', '2. B\n3. A');
    const prepared = preparePdfRecreation(pdf);
    expect(prepared.omitted).toBe(1);
    expect(prepared.text).not.toContain('Which diagram matches?');
    const verify = (modelText: string) =>
      verifyRecreatedQuiz(parseQuizMarkdown(modelText), [prepared.text], new Set([0]));
    expect(verify(markdown).questions).toHaveLength(2);
    expect(() => verify(markdown.split('## Q2')[0])).toThrow(/2 numbered source questions/);
    expect(() => verify(markdown.replace('- [x] 150\n- [ ] 100', '- [ ] 150\n- [x] 100')))
      .toThrow(/supplied answer key/);
  });

  it('recognizes an empty final choice before a page boundary', () => {
    expect(preparePdfRecreation('1. Which diagram matches?\nA. Triangle\nB.\n[p. 2]\nAnswers\n1. B'))
      .toEqual({ text: '', omitted: 1 });
  });

  it('recognizes a missing choice when the key refers to its absent label', () => {
    expect(preparePdfRecreation('1. Which diagram matches?\n(A) Triangle\n(C) Square\nAnswers\n1. B'))
      .toEqual({ text: '', omitted: 1 });
  });

  it('keeps choices whose text starts on the next line', () => {
    const pdf = source.replace('(A) 60', '(A)\n60');
    expect(preparePdfRecreation(pdf)).toEqual({ text: pdf, omitted: 0 });
    expect(verifyRecreatedQuiz(parseQuizMarkdown(markdown), [pdf]).questions).toHaveLength(2);
  });
});
