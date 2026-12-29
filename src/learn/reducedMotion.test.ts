import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Returns the text inside every `@media (prefers-reduced-motion: reduce)` block in a stylesheet.
function reducedMotionCss(path: string): string {
  const css = readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  const blocks: string[] = [];
  const re = /@media \(prefers-reduced-motion: reduce\)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(css))) {
    let depth = 1;
    let i = re.lastIndex;
    while (depth > 0 && i < css.length) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    blocks.push(css.slice(re.lastIndex, i - 1));
  }
  return blocks.join('\n');
}

const cases: Array<[string, string]> = [
  ['src/learn/review.css', '.srs-card'],
  ['src/learn/review.css', '.srs-progress span'],
  ['src/learn/review.css', '.srs-rate.auto-advancing::after'],
  ['src/styles.css', '.mv-toast-spin'],
  ['src/styles.css', '.new-badge.grading'],
  ['src/styles.css', '.study-chat-thinking span'],
  ['src/styles.css', '.new-quiz-spinner'],
  ['src/settings/metrics.css', '.um-spin'],
  ['src/settings/metrics.css', '.um-tile-skel'],
];

describe('prefers-reduced-motion coverage', () => {
  it.each(cases)('%s turns off or tones down %s', (path, selector) => {
    expect(reducedMotionCss(path), `reduced-motion rule missing for ${selector}`).toContain(selector);
  });
});
