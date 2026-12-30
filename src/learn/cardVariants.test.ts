import { describe, expect, it, vi } from 'vitest';
import { AiClient, type AiProvider } from '../ai';
import { resolveReviewSettings } from '../settings/types';
import { newSched, State } from './scheduler';
import type { StoredCard } from './types';
import { cardsFromNote } from './buildCards';
import {
  buildVariantsPrompt,
  CardVariantStore,
  generateCardVariants,
  parseVariantsReply,
  variantAsReviewCard,
  VARIANTS_FILE,
  type VariantDataAdapter,
} from './cardVariants';

const basicCard = cardsFromNote(
  'os.md',
  'What is thrashing? :: When a system spends more time swapping pages between RAM and disk than executing work.',
)[0];

const clozeCard = cardsFromNote(
  'os.md',
  'A {{translation lookaside buffer}} caches recent virtual-to-physical page translations.',
)[0];

const mcqCard = cardsFromNote(
  'os.md',
  '?mcq\nWhich scheduling policy can starve long jobs?\n- [x] Shortest Job First\n- [ ] Round Robin\n- [ ] FIFO',
)[0];

function memoryAdapter() {
  const files = new Map<string, string>();
  const adapter: VariantDataAdapter = {
    read: vi.fn(async (name: string) => files.get(name) ?? null),
    write: vi.fn(async (name: string, content: string) => {
      files.set(name, content);
    }),
  };
  return { files, adapter };
}

function fakeClient(reply: string) {
  const complete = vi.fn(async () => reply);
  const provider: AiProvider = { id: 'fake', label: 'Fake', complete };
  return { client: new AiClient(provider), complete };
}

describe('cardVariants parsing & validation', () => {
  it('uses an IPC-safe filename in .vault/', () => {
    expect(VARIANTS_FILE).toMatch(/^\.vault\/[\w.-]+\.(?:json|jsonl)$/);
  });

  it('parses fenced JSON for basic/cloze variants and drops duplicates of original', () => {
    const raw = `Sure!\n\`\`\`json\n${JSON.stringify({
      variants: [
        // Duplicate of original — must be dropped.
        { style: 'rephrased', front: 'What is thrashing?', back: 'Dup' },
        { style: 'rephrased', front: 'Why can adding more processes suddenly collapse CPU utilization?', back: 'Because the working sets no longer fit in RAM, causing constant page faults and disk swapping (thrashing).' },
        { style: 'scenario', front: 'A server has 98% disk I/O and 2% CPU with high page-fault rate. What is happening?', back: 'Thrashing: memory pressure forces continual paging instead of useful execution.' },
        // Duplicate of previous scenario — must be dropped.
        { style: 'contrast', front: 'A server has 98% disk I/O and 2% CPU with high page-fault rate. What is happening?', back: 'Dup' },
        { style: 'contrast', front: 'How does thrashing differ from being CPU-bound?', back: 'CPU-bound work saturates the processor with computation; thrashing stalls on memory-to-disk paging.' },
      ],
    })}\n\`\`\``;
    const parsed = parseVariantsReply(raw, basicCard);
    expect(parsed).toHaveLength(3);
    expect(parsed.map((v) => v.style)).toEqual(['rephrased', 'scenario', 'contrast']);
    for (const v of parsed) {
      expect(v.kind).toBe('basic');
    }
  });

  it('validates MCQ variants and drops invalid or duplicate options', () => {
    const raw = JSON.stringify({
      variants: [
        // Too few options — dropped.
        { style: 'rephrased', prompt: 'Invalid 1?', options: [{ text: 'Only one', correct: true }] },
        // No correct option — dropped.
        { style: 'rephrased', prompt: 'Invalid 2?', options: [{ text: 'A', correct: false }, { text: 'B', correct: false }] },
        // Valid with duplicate option deduped.
        {
          style: 'scenario',
          prompt: 'A batch queue keeps getting preempted by short requests and one report never finishes. Which policy explains this?',
          options: [
            { text: 'Shortest Job First', correct: true },
            { text: 'shortest job first', correct: true },
            { text: 'Round Robin', correct: false },
            { text: 'FIFO', correct: false },
          ],
        },
      ],
    });
    const parsed = parseVariantsReply(raw, mcqCard);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].kind).toBe('mcq');
    if (parsed[0].kind === 'mcq') {
      expect(parsed[0].options).toHaveLength(3);
      expect(parsed[0].options.some((o) => o.correct)).toBe(true);
    }
  });

  it('returns [] on malformed JSON', () => {
    for (const bad of ['', 'nope', '{}', '{"variants":"bad"}', '{broken']) {
      expect(parseVariantsReply(bad, basicCard)).toEqual([]);
    }
  });

  it('keeps the real card id and source when wrapping a variant as a ReviewCard', () => {
    const [variant] = parseVariantsReply(
      JSON.stringify({
        variants: [{ style: 'scenario', front: 'Applied prompt', back: 'Applied answer' }],
      }),
      basicCard,
    );
    const display = variantAsReviewCard(basicCard, variant);
    expect(display.id).toBe(basicCard.id);
    expect(display.source).toEqual(basicCard.source);
    expect(display).toMatchObject({ kind: 'basic', front: 'Applied prompt', back: 'Applied answer' });
    // Real card itself is untouched.
    expect(basicCard).toMatchObject({ kind: 'basic', front: 'What is thrashing?' });
  });
});

describe('CardVariantStore persistence & rotation', () => {
  it('uses cached alternatives only when the progress cadence allows one', () => {
    const { adapter } = memoryAdapter();
    const store = new CardVariantStore('/v', adapter);
    const variants = parseVariantsReply(
      JSON.stringify({
        variants: [
          { style: 'rephrased', front: 'V1', back: 'B1' },
          { style: 'scenario', front: 'V2', back: 'B2' },
          { style: 'contrast', front: 'V3', back: 'B3' },
        ],
      }),
      basicCard,
    );
    store.set(basicCard, variants);

    const progress: StoredCard = {
      path: 'os.md', kind: 'basic', fp: 'test',
      sched: { ...newSched(0), state: State.Review, reps: 4, stability: 5 },
      variants: { successfulDays: 2, originalReviews: 2, shown: 0 },
    };
    expect(store.pickStartIndex(basicCard, undefined, 'rotate')).toBe(0);
    expect(store.pickStartIndex(basicCard, progress, 'rotate')).toBe(1);
    progress.variants!.shown = 1;
    expect(store.pickStartIndex(basicCard, progress, 'rotate')).toBe(2);
    progress.variants!.shown = 3;
    expect(store.pickStartIndex(basicCard, progress, 'rotate')).toBe(1);
    progress.variants!.originalReviews = 1;
    expect(store.pickStartIndex(basicCard, progress, 'rotate')).toBe(0);
    progress.variants!.originalReviews = 2;
    expect(store.pickStartIndex(basicCard, progress, 'off')).toBe(0);
    expect(store.pickStartIndex({ ...basicCard, id: 'uncached' }, progress, 'rotate')).toBe(0);
  });

  it('persists variants across reload and invalidates them when the real card changes', async () => {
    const { adapter } = memoryAdapter();
    const store = new CardVariantStore('/v', adapter);
    await store.load();
    const variants = parseVariantsReply(
      JSON.stringify({
        variants: [{ style: 'rephrased', front: 'Fresh angle', back: 'Same core idea' }],
      }),
      basicCard,
    );
    store.set(basicCard, variants);
    await store.whenSaved();

    const reloaded = new CardVariantStore('/v', adapter);
    await reloaded.load();
    expect(reloaded.get(basicCard)).toHaveLength(1);

    // Real card edited → fingerprint mismatch automatically ignores stale variants.
    const editedCard = { ...basicCard, front: 'Define memory thrashing clearly?' };
    expect(reloaded.get(editedCard)).toEqual([]);
  });

  it('recovers cleanly from corrupted storage', async () => {
    const { adapter, files } = memoryAdapter();
    files.set(VARIANTS_FILE, '{corrupted');
    const store = new CardVariantStore('/v', adapter);
    await store.load();
    expect(store.isLoaded).toBe(true);
    expect(store.get(basicCard)).toEqual([]);
  });
});

describe('generateCardVariants (e2e)', () => {
  it('builds grounded prompts and generates variants without mutating the original card', async () => {
    const prompt = buildVariantsPrompt(clozeCard, 'Virtual memory uses a TLB hardware cache.');
    expect(prompt).toContain('translation lookaside buffer');
    expect(prompt).toContain('TLB hardware cache');

    const { client, complete } = fakeClient(
      JSON.stringify({
        variants: [
          { style: 'rephrased', front: 'Which CPU cache speeds up virtual address lookup?', back: 'The TLB.' },
          { style: 'scenario', front: 'A program jumps randomly across huge memory pages and slows down — which cache misses spike?', back: 'TLB misses.' },
        ],
      }),
    );
    const result = await generateCardVariants(client, clozeCard, { noteContext: 'Virtual memory uses a TLB hardware cache.' });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(2);
    expect(clozeCard.kind).toBe('cloze');
  });

  it('resolves dynamicVariants setting safely', () => {
    expect(resolveReviewSettings({}).dynamicVariants).toBe('rotate');
    // Retire the old manual mode without leaving users with inactive variants.
    expect(resolveReviewSettings({ dynamicVariants: 'on_demand' }).dynamicVariants).toBe('rotate');
    expect(resolveReviewSettings({ dynamicVariants: 'off' }).dynamicVariants).toBe('off');
    expect(resolveReviewSettings({ dynamicVariants: 'invalid' }).dynamicVariants).toBe('rotate');
  });
});
