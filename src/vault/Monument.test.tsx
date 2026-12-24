import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { QUIZ_RANKS, rankProgress } from './homeMilestones';
import { Monument } from './Monument';

describe('Monument', () => {
  it.each(QUIZ_RANKS)('builds every earned piece through $name', stage => {
    const html = renderToStaticMarkup(<Monument stage={stage} />);
    const keys = [...html.matchAll(/data-material="([^"]+)"/g)].map(match => match[1]);
    expect(keys.sort()).toEqual(QUIZ_RANKS.filter(tier => tier.min <= stage.min).map(tier => tier.key).sort());
  });

  it('lets a returning user showcase amber at 100 quizzes without losing the marble columns', () => {
    const stage = rankProgress(100).current;
    const html = renderToStaticMarkup(<Monument stage={stage} centerpiece={rankProgress(3).current} />);
    expect(html).toContain('Marble columns · Amber centerpiece');
    expect(html).toContain('data-material="marble"');
    expect(html).not.toContain('data-material="ruby"');
  });

  it('falls back to the stage material if a favorite has not been earned', () => {
    const html = renderToStaticMarkup(<Monument stage={QUIZ_RANKS[0]} centerpiece={rankProgress(100).current} />);
    expect(html).toContain('Sand centerpiece');
  });
});
