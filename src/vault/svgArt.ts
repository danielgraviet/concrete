/** Small helpers for the home screen's generated SVG art. */

/** React ids contain characters that break `url(#…)` references; keep only safe ones. */
export function svgId(reactId: string): string {
  return `mv${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

/** Deterministic PRNG (mulberry32) so textures render identically on every render. */
export function seededRandom(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
