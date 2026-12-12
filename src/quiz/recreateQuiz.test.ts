import { describe, expect, it, vi } from 'vitest';
import { quizDocumentToMarkdown } from './guardrails';
import { parseQuizMarkdown } from './parseQuizMarkdown';
import { presentQuiz } from './present';
import { describePdfChoices, preparePdfRecreation, verifyRecreatedQuiz } from './recreateQuiz';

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

  it('accepts table formatting while preserving the PDF text and checking every cell', () => {
    const pdf = `32. A clinic records the following counts:
Migraine Tension Cluster
Nausea 21 5 4
No nausea 9 45 16
What is the probability of a migraine?
(A) About 0.13.
(B) About 0.71.`;
    const reply = `## Q1 · mcq

A clinic records the following counts:

| Migraine | Tension | Cluster |
| --- | --- | --- |
| Nausea | 21 | 5 | 4 |
| No nausea | 9 | 45 | 16 |

What is the probability of a migraine?

- [ ] About 0.13.
- [x] About 0.71.`;
    const verify = (text: string) => verifyRecreatedQuiz(parseQuizMarkdown(text), [pdf]);
    expect(verify(reply).questions[0].prompt).toContain('Nausea 21 5 4\nNo nausea 9 45 16');
    expect(() => verify(reply.replace('| 21 |', '| 12 |'))).toThrow(/wording/);
    expect(() => verify(reply.replace('| Nausea | 21 | 5 | 4 |\n', ''))).toThrow(/wording/);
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

describe('describePdfChoices', () => {
  const pdf = `[p. 5]
15. Which normal Q-Q plot shows right skew?
(A) Panel 1.
(B) Panel 2.
[p. 6]
16. What does the vertical axis measure?
(A) Observed values
(B) Sample size
Answer key
15. B
16. A`;

  it('describes only the visual question and preserves the text choices and answer key', async () => {
    const describe = vi.fn(async () => ({
      A: 'The points follow a straight diagonal.',
      B: 'The points curve upward, with the upper tail above the reference line.',
    }));
    const enriched = await describePdfChoices(pdf, describe);
    expect(describe).toHaveBeenCalledExactlyOnceWith(5, '15', expect.stringContaining('Panel 2.'));
    expect(enriched).toContain('(A) Panel 1. The points follow a straight diagonal.');
    expect(enriched).toContain('(B) Panel 2. The points curve upward');
    expect(enriched).toContain(pdf.slice(pdf.indexOf('16. What')));
    expect(preparePdfRecreation(enriched)).toEqual({ text: enriched, omitted: 0 });
  });

  it('omits the question when the image descriptions are incomplete', async () => {
    const enriched = await describePdfChoices(pdf, async () => ({ A: 'The points follow a straight diagonal.' }));
    expect(preparePdfRecreation(enriched).omitted).toBe(1);
    expect(preparePdfRecreation(enriched).text).not.toContain('Which normal Q-Q plot');
  });

  it('keeps the printed stem when PDF extraction splices plot ticks into its first line', async () => {
    const extracted = `[p. 5]
15. Each panel below is a normal Q-Q plot of 200 observations.2 1 0 1 2
normal quantiles
15
20
data
Panel 1
2 1 0 1 2
normal quantiles
20
25
data
Panel 2
Which panel shows right-skewed data?
(A) Panel 1.
(B) Panel 2.
Answer key
15. B`;
    const describe = async () => ({ A: 'Points follow a line.', B: 'Points bend upward.' });
    const enriched = await describePdfChoices(extracted, describe);
    const prepared = preparePdfRecreation(enriched);
    const reply = `## Q1 · mcq

Each panel below is a normal Q-Q plot of 200 observations.
Which panel shows right-skewed data?

- [ ] Panel 1. Points follow a line.
- [x] Panel 2. Points bend upward.`;
    expect(prepared.omitted).toBe(0);
    expect(verifyRecreatedQuiz(parseQuizMarkdown(reply), [prepared.text]).questions[0].prompt)
      .toBe('Each panel below is a normal Q-Q plot of 200 observations.\nWhich panel shows right-skewed data?');
    expect(() => verifyRecreatedQuiz(parseQuizMarkdown(reply.replace('200', '100')), [prepared.text]))
      .toThrow(/wording/);
    expect(await describePdfChoices(extracted.replace('data\nPanel 2', 'data\nPanel 3'), describe))
      .toContain('normal quantiles');
  });
});
