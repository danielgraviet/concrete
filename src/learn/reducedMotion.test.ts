import { describe, expect, it } from 'vitest';

// The app's tsconfig has no Node types (it targets the browser), so load fs
// dynamically behind a minimal type, as pptxContext.test.ts does.
interface NodeFs {
  readFileSync(file: URL, encoding: 'utf8'): string;
}

const nodeModule = (name: string): Promise<unknown> => import(/* @vite-ignore */ name);

// Returns the text inside every `@media (prefers-reduced-motion: reduce)` block in a stylesheet.
async function reducedMotionCss(path: string): Promise<string> {
  const fs = (await nodeModule('node:fs')) as NodeFs;
  const css = fs.readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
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
  it.each(cases)('%s turns off or tones down %s', async (path, selector) => {
    expect(await reducedMotionCss(path), `reduced-motion rule missing for ${selector}`).toContain(selector);
  });
});
