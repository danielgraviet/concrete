import {
  CARD_GENERATION_MODEL,
  CARD_GENERATION_PROVIDER,
  ChatModelProvider,
  truncateNoteContext,
  type AiClient,
} from '../ai';
import { getBackend } from '../backend';
import type { DynamicVariantsMode } from '../settings/types';
import { clozeAnswer } from './CardFace';
import { cardFingerprint, normalizeCardText } from './cardId';
import { clozeDisplaySegments } from './parseNoteCards';
import type { ReviewCard } from './types';

export const VARIANTS_FILE = '.vault/card-variants.json';

export type VariantStyle = 'rephrased' | 'scenario' | 'contrast';

export type CardVariant =
  | { id: string; style: VariantStyle; kind: 'basic'; front: string; back: string }
  | {
      id: string;
      style: VariantStyle;
      kind: 'mcq';
      prompt: string;
      options: Array<{ id: string; text: string; correct: boolean }>;
    };

export type StoredVariantSet = {
  /** Fingerprint of the real card these variants were generated from. */
  fp: string;
  variants: CardVariant[];
  createdAt: number;
};

type VariantsFile = {
  version: 1;
  byCard: Record<string, StoredVariantSet>;
};

export type VariantDataAdapter = {
  read(name: string): Promise<string | null>;
  write(name: string, content: string): Promise<void>;
};

function adapterFor(root: string): VariantDataAdapter {
  const api = getBackend().vault;
  if (root && api?.readData && api.writeData) {
    const { readData, writeData } = api;
    return {
      read: (name) => readData(root, name),
      write: async (name, content) => {
        await writeData(root, name, content);
      },
    };
  }
  const key = `mv:variants:${root || '__demo__'}`;
  return {
    read: async () => {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    write: async (_name, content) => {
      try {
        localStorage.setItem(key, content);
      } catch {
        // Storage unavailable.
      }
    },
  };
}

const VALID_STYLES = new Set<VariantStyle>(['rephrased', 'scenario', 'contrast']);
const MAX_VARIANTS_PER_CARD = 4;
const MAX_FIELD_CHARS = 1200;
const MAX_NOTE_CONTEXT_CHARS = 1800;

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidVariant(value: unknown): value is CardVariant {
  if (!isObject(value)) return false;
  if (typeof value.id !== 'string' || !value.id) return false;
  if (!VALID_STYLES.has(value.style as VariantStyle)) return false;
  if (value.kind === 'basic') {
    return typeof value.front === 'string' && value.front.trim().length > 0 && typeof value.back === 'string' && value.back.trim().length > 0;
  }
  if (value.kind === 'mcq') {
    if (typeof value.prompt !== 'string' || !value.prompt.trim() || !Array.isArray(value.options)) return false;
    if (value.options.length < 2) return false;
    const validOpts = value.options.every(
      (opt) => isObject(opt) && typeof opt.id === 'string' && typeof opt.text === 'string' && opt.text.trim().length > 0 && typeof opt.correct === 'boolean',
    );
    return validOpts && value.options.some((opt) => (opt as { correct: boolean }).correct);
  }
  return false;
}

function coerceFile(raw: unknown): VariantsFile {
  const out: VariantsFile = { version: 1, byCard: {} };
  if (!isObject(raw) || !isObject(raw.byCard)) return out;
  for (const [cardId, value] of Object.entries(raw.byCard)) {
    if (!isObject(value) || typeof value.fp !== 'string' || !Array.isArray(value.variants)) continue;
    const variants = value.variants.filter(isValidVariant).slice(0, MAX_VARIANTS_PER_CARD);
    if (variants.length === 0) continue;
    out.byCard[cardId] = {
      fp: value.fp,
      variants,
      createdAt: typeof value.createdAt === 'number' ? value.createdAt : 0,
    };
  }
  return out;
}

function originalPromptText(card: ReviewCard): string {
  if (card.kind === 'basic') return card.front;
  if (card.kind === 'cloze') {
    return clozeDisplaySegments(card.text, card.group)
      .map((seg) => (seg.type === 'text' ? seg.value : seg.hidden ? '_____' : seg.answer))
      .join('');
  }
  return card.question.prompt;
}

function originalAnswerText(card: ReviewCard): string {
  if (card.kind === 'basic') return card.back;
  if (card.kind === 'cloze') return clozeAnswer(card);
  return card.question.options
    .map((opt) => `- [${opt.correct ? 'x' : ' '}] ${opt.text}`)
    .join('\n');
}

function extractFirstJsonObject(text: string): string | null {
  const stripped = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = stripped.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return stripped.slice(start, i + 1);
    }
  }
  return null;
}

/** Build the prompt to generate 3 distinct intuition-building variants for a card. */
export function buildVariantsPrompt(card: ReviewCard, noteContext?: string): string {
  const contextBlock = noteContext?.trim()
    ? `\nSource note excerpt (use for accuracy & terminology):\n${truncateNoteContext(noteContext, MAX_NOTE_CONTEXT_CHARS)}\n`
    : '';
  const origPrompt = originalPromptText(card);
  const origAnswer = originalAnswerText(card);

  if (card.kind === 'mcq') {
    return [
      'Generate 3 distinct multiple-choice practice variants for the same underlying concept as the flashcard below.',
      'The original card is kept separately — make these genuinely different so the learner cannot rely on surface wording or memorizing option shapes:',
      '1. "rephrased": re-ask the same concept from a fresh angle with new distractors.',
      '2. "scenario": embed the concept in a concrete applied scenario with plausible distractors.',
      '3. "contrast": ask what changes if an assumption breaks or compare against a common misconception.',
      'Keep every option concise, plausible, and similar in length. Mark at least one option correct.',
      'Return ONLY valid JSON (no markdown fences, no commentary):',
      '{"variants":[{"style":"rephrased"|"scenario"|"contrast","prompt":"...","options":[{"text":"...","correct":true|false}]}]}',
      contextBlock,
      `Original question: ${origPrompt}`,
      `Original options:\n${origAnswer}`,
    ].join('\n');
  }

  return [
    'Generate 3 distinct flashcard variants that test the SAME underlying concept as the flashcard below.',
    'The original card is kept separately — make each variant genuinely different so the learner builds intuition instead of memorizing wording:',
    '1. "rephrased": ask the same idea from a fresh angle without reusing the original phrasing.',
    '2. "scenario": a concrete applied scenario requiring the learner to use the concept.',
    '3. "contrast": a counterfactual ("what happens if…?") or contrast against a plausible misconception.',
    'Keep each front and back crisp, accurate, and grounded in the concept (1-3 sentences max).',
    'Return ONLY valid JSON (no markdown fences, no commentary):',
    '{"variants":[{"style":"rephrased"|"scenario"|"contrast","front":"...","back":"..."}]}',
    contextBlock,
    `Original card type: ${card.kind}`,
    `Original prompt: ${origPrompt}`,
    `Original answer: ${origAnswer}`,
  ].join('\n');
}

function clampText(value: unknown, maxLen = MAX_FIELD_CHARS): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLen) : '';
}

/** Strictly parse, deduplicate, and validate generated variants against the original card. */
export function parseVariantsReply(raw: string, card: ReviewCard): CardVariant[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const jsonText = extractFirstJsonObject(raw);
  if (!jsonText) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }
  if (!isObject(parsed) || !Array.isArray(parsed.variants)) return [];

  const seenPrompts = new Set<string>([normalizeCardText(originalPromptText(card))]);
  const out: CardVariant[] = [];

  for (let i = 0; i < parsed.variants.length && out.length < MAX_VARIANTS_PER_CARD; i += 1) {
    const item = parsed.variants[i];
    if (!isObject(item)) continue;
    const rawStyle = typeof item.style === 'string' ? item.style.toLowerCase().trim() : '';
    const style: VariantStyle = VALID_STYLES.has(rawStyle as VariantStyle)
      ? (rawStyle as VariantStyle)
      : (['rephrased', 'scenario', 'contrast'][out.length % 3] as VariantStyle);
    const id = `${card.id}-v${out.length + 1}-${style}`;

    if (card.kind === 'mcq') {
      const prompt = clampText(item.prompt);
      const normPrompt = normalizeCardText(prompt);
      if (!prompt || !normPrompt || seenPrompts.has(normPrompt)) continue;
      if (!Array.isArray(item.options)) continue;
      const seenOpt = new Set<string>();
      const options: Array<{ id: string; text: string; correct: boolean }> = [];
      for (const rawOpt of item.options) {
        if (!isObject(rawOpt) || typeof rawOpt.correct !== 'boolean') continue;
        const text = clampText(rawOpt.text, 400);
        const normOpt = normalizeCardText(text);
        if (!text || !normOpt || seenOpt.has(normOpt)) continue;
        seenOpt.add(normOpt);
        options.push({ id: `${id}-opt-${options.length + 1}`, text, correct: rawOpt.correct });
      }
      if (options.length < 2 || !options.some((opt) => opt.correct)) continue;
      seenPrompts.add(normPrompt);
      out.push({ id, style, kind: 'mcq', prompt, options });
      continue;
    }

    const front = clampText(item.front ?? item.prompt);
    const back = clampText(item.back ?? item.answer);
    const normFront = normalizeCardText(front);
    if (!front || !back || !normFront || seenPrompts.has(normFront)) continue;
    seenPrompts.add(normFront);
    out.push({ id, style, kind: 'basic', front, back });
  }

  return out;
}

/** Generate dynamic variants for a card using the fast OpenRouter/Cerebras model. */
export async function generateCardVariants(
  client: AiClient,
  card: ReviewCard,
  options?: { noteContext?: string },
): Promise<CardVariant[]> {
  const payload = {
    prompt: buildVariantsPrompt(card, options?.noteContext),
    maxTokens: 1200,
    temperature: 0.5,
    operation: 'card_variants',
    provider: { ...CARD_GENERATION_PROVIDER },
    reasoning: { enabled: false, effort: 'none' as const },
  };
  const raw = getBackend().ai?.chatCompletions
    ? await new ChatModelProvider('openrouter', CARD_GENERATION_MODEL).complete(payload)
    : await client.getProvider().complete(payload);
  return parseVariantsReply(raw, card);
}

/**
 * Wrap a variant as a display-only `ReviewCard` carrying the real card's `id` and `source`,
 * so FSRS scheduling, source linking, edit, and delete all stay anchored to the real card.
 */
export function variantAsReviewCard(original: ReviewCard, variant: CardVariant): ReviewCard {
  if (variant.kind === 'mcq') {
    return {
      kind: 'mcq',
      id: original.id,
      question: {
        id: `${variant.id}-q`,
        type: 'mcq',
        prompt: variant.prompt,
        options: variant.options,
      },
      source: original.source,
    };
  }
  return {
    kind: 'basic',
    id: original.id,
    front: variant.front,
    back: variant.back,
    source: original.source,
  };
}

/**
 * Persistent cache of generated dynamic card variants in `.vault/card-variants.json`.
 * Never mutates notes or the user's real cards; invalidates automatically if the card's
 * fingerprint changes.
 */
export class CardVariantStore {
  private data: VariantsFile = { version: 1, byCard: {} };
  private adapter: VariantDataAdapter;
  private listeners = new Set<() => void>();
  private saving: Promise<void> = Promise.resolve();
  private loaded = false;
  version = 0;

  constructor(root: string, adapter?: VariantDataAdapter) {
    this.adapter = adapter ?? adapterFor(root);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  get isLoaded(): boolean {
    return this.loaded;
  }

  async load(): Promise<void> {
    try {
      const raw = await this.adapter.read(VARIANTS_FILE);
      this.data = raw ? coerceFile(JSON.parse(raw)) : { version: 1, byCard: {} };
    } catch {
      this.data = { version: 1, byCard: {} };
    }
    this.loaded = true;
    this.emit();
  }

  /** Valid cached variants for `card`, or empty array if none or card text changed. */
  get(card: ReviewCard): CardVariant[] {
    const entry = this.data.byCard[card.id];
    if (!entry) return [];
    if (entry.fp !== cardFingerprint(card)) return [];
    return entry.variants;
  }

  /** Store freshly generated variants for `card` (keeping the real card untouched). */
  set(card: ReviewCard, variants: CardVariant[], now = Date.now()): void {
    const clean = variants.filter(isValidVariant).slice(0, MAX_VARIANTS_PER_CARD);
    if (clean.length === 0) return;
    this.data.byCard[card.id] = {
      fp: cardFingerprint(card),
      variants: clean,
      createdAt: now,
    };
    this.emit();
    this.persist();
  }

  clear(cardId: string): void {
    if (!(cardId in this.data.byCard)) return;
    delete this.data.byCard[cardId];
    this.emit();
    this.persist();
  }

  /**
   * Deterministically pick the starting face index for a card showing:
   * `0` = real original card, `1..N` = variant `i - 1`.
   * New cards (`reps === 0`) always show the real card first.
   */
  pickStartIndex(card: ReviewCard, reps: number, mode: DynamicVariantsMode): number {
    if (mode !== 'rotate') return 0;
    const variants = this.get(card);
    if (variants.length === 0 || reps <= 0) return 0;
    return reps % (variants.length + 1);
  }

  whenSaved(): Promise<void> {
    return this.saving;
  }

  private persist(): void {
    const serialized = JSON.stringify(this.data);
    this.saving = this.saving.then(async () => {
      try {
        await this.adapter.write(VARIANTS_FILE, serialized);
      } catch (error) {
        console.error('[variants] could not save dynamic card variants', error);
      }
    });
  }

  private emit(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}
