import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { FeynmanFeedback } from './FeynmanFeedback';
import type { FeynmanCard, FeynmanGrade } from './feynmanJudge';

const card: FeynmanCard = { id: 'energy', kind: 'basic', front: 'Why ATP?', back: 'ATP transfers energy to cellular processes.', source: { path: 'biology.md', line: 0, origin: 'note' } };
const grade: FeynmanGrade = { score: 0.5, verdict: 'partial', rating: 'hard', feedback: 'You are close.', missing: 'Explain how ATP transfers energy.', modelAnswer: 'ATP couples energy release to work in the cell.', intuition: 'Energy currency.' };

describe('Feynman feedback', () => {
  it('shows only the verdict, useful addition, and model answer', () => {
    const html = renderToStaticMarkup(<FeynmanFeedback card={card} grade={grade} />);
    expect(html).toContain('Almost there');
    expect(html).toContain('Add:');
    expect(html).toContain(grade.missing);
    expect(html).toContain(grade.modelAnswer);
    expect(html).not.toContain('Your answer');
    expect(html).not.toContain('<details');
    expect(html).not.toContain(grade.feedback);
    expect(html).not.toContain(grade.intuition);
    expect(html).not.toContain(card.back);
  });

  it('celebrates strong answers without manufacturing a gap', () => {
    const html = renderToStaticMarkup(<FeynmanFeedback card={card} grade={{ ...grade, score: 1, verdict: 'strong', rating: 'good' }} />);
    expect(html).toContain('Got it');
    expect(html).not.toContain('Add:');
    expect(html).not.toContain('<details');
  });

  it('uses the reference answer without offline notices or keyword feedback', () => {
    const html = renderToStaticMarkup(<FeynmanFeedback card={card} grade={{ ...grade, modelAnswer: undefined, offline: true }} />);
    expect(html).toContain(card.back);
    expect(html).not.toContain('Offline estimate');
    expect(html).not.toContain('check against the answer');
    expect(html).not.toContain('Add:');
    expect(html).not.toContain(grade.missing);
  });

  it('omits the addition when there is no useful gap', () => {
    const html = renderToStaticMarkup(<FeynmanFeedback card={card} grade={{ ...grade, missing: undefined }} />);
    expect(html).not.toContain('Add:');
    expect(html).toContain(grade.modelAnswer);
  });

  it('restores the complete cloze context in fallback model answers', () => {
    const cloze: FeynmanCard = { ...card, kind: 'cloze', text: 'The {{mitochondria}} produces ATP.', group: '#1' };
    const html = renderToStaticMarkup(<FeynmanFeedback card={cloze} grade={{ ...grade, modelAnswer: undefined }} />);
    expect(html).toContain('The mitochondria produces ATP.');
  });
});
