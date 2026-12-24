import { describe, expect, it } from 'vitest';
import { parseAutoQuizCounts } from './autoComposition';

describe('parseAutoQuizCounts', () => {
  it('keeps typical generate estimates as returned', () => {
    const raw = JSON.stringify({
      mcqCount: 18,
      clozeCount: 2,
      openCount: 3,
      codeCount: 0,
      sourceIntent: 'generate',
    });

    expect(parseAutoQuizCounts(raw)).toEqual({
      mcqCount: 18,
      clozeCount: 2,
      openCount: 3,
      codeCount: 0,
      sourceIntent: 'generate',
    });
  });

  it('clamps overshooting generate estimates to per-type and total caps', () => {
    const raw = JSON.stringify({
      mcqCount: 18,
      clozeCount: 5,
      openCount: 10,
      codeCount: 5,
      sourceIntent: 'generate',
    });

    expect(parseAutoQuizCounts(raw)).toEqual({
      mcqCount: 18,
      clozeCount: 2,
      openCount: 3,
      codeCount: 2,
      sourceIntent: 'generate',
    });
  });

  it('trims mcqCount so generate totals stay at or below 25', () => {
    const raw = JSON.stringify({
      mcqCount: 30,
      clozeCount: 2,
      openCount: 3,
      codeCount: 0,
      sourceIntent: 'generate',
    });

    expect(parseAutoQuizCounts(raw)).toEqual({
      mcqCount: 20,
      clozeCount: 2,
      openCount: 3,
      codeCount: 0,
      sourceIntent: 'generate',
    });
  });

  it('preserves smaller generate estimates for short sources', () => {
    const raw = JSON.stringify({
      mcqCount: 5,
      clozeCount: 1,
      openCount: 1,
      codeCount: 0,
      sourceIntent: 'generate',
    });

    expect(parseAutoQuizCounts(raw)).toEqual({
      mcqCount: 5,
      clozeCount: 1,
      openCount: 1,
      codeCount: 0,
      sourceIntent: 'generate',
    });
  });

  it('leaves recreate and similar estimates unclamped per type up to 50 total', () => {
    expect(
      parseAutoQuizCounts(
        JSON.stringify({
          mcqCount: 18,
          clozeCount: 5,
          openCount: 10,
          codeCount: 5,
          sourceIntent: 'recreate',
        }),
      ),
    ).toEqual({
      mcqCount: 18,
      clozeCount: 5,
      openCount: 10,
      codeCount: 5,
      sourceIntent: 'recreate',
    });

    expect(
      parseAutoQuizCounts(
        JSON.stringify({
          mcqCount: 30,
          clozeCount: 10,
          openCount: 15,
          codeCount: 5,
          sourceIntent: 'similar',
        }),
      ),
    ).toEqual({
      mcqCount: 30,
      clozeCount: 10,
      openCount: 10,
      codeCount: 0,
      sourceIntent: 'similar',
    });
  });

  it('defaults unknown sourceIntent to generate and applies generate clamps', () => {
    const raw = '```json\n{"mcqCount":28,"clozeCount":4,"openCount":6,"codeCount":4,"sourceIntent":"unknown"}\n```';

    expect(parseAutoQuizCounts(raw)).toEqual({
      mcqCount: 18,
      clozeCount: 2,
      openCount: 3,
      codeCount: 2,
      sourceIntent: 'generate',
    });
  });

  it('throws on missing or invalid JSON', () => {
    expect(() => parseAutoQuizCounts('no json here')).toThrow('usable quiz estimate');
    expect(() => parseAutoQuizCounts('{bad json}')).toThrow('invalid quiz estimate');
  });
});
