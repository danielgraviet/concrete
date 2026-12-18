import { parseNoteCards, type ParsedNoteCard } from '../../learn/parseNoteCards';
import { parseWikilinks } from '../../graph/wikilinks';

export interface DemoQuiz {
  prompt: string;
  options: Array<{ text: string; correct: boolean }>;
  explanation: string;
}

export interface DemoPreset {
  id: string;
  label: string;
  path: string;
  /** Simulated existing note titles so we can distinguish resolved vs missing [[wikilinks]]. */
  knownNotes: string[];
  markdown: string;
  quiz: DemoQuiz;
  gapHint: {
    topic: string;
    category: 'revisit' | 'bridge' | 'verify';
    reason: string;
    next: string;
  };
}

export const DEMO_PRESETS: DemoPreset[] = [
  {
    id: 'bayes',
    label: 'Bayes',
    path: 'Stats/Bayes.md',
    knownNotes: ['Probability', 'Likelihood'],
    markdown: `# Bayes' Theorem

Updates a belief after observing evidence, linking [[Probability]] to [[Conjugate Priors]].

The {{posterior}} is proportional to likelihood × prior.

Why does the denominator matter? :: It normalizes the distribution so probabilities sum to 1.`,
    quiz: {
      prompt: 'A rare condition affects 1% of people. A test has 90% sensitivity and 10% false-positive rate. If someone tests positive, is their probability closest to:',
      options: [
        { text: 'About 8% — the low base rate dominates', correct: true },
        { text: 'About 90% — equal to test sensitivity', correct: false },
        { text: 'About 50% — a positive result splits the odds', correct: false },
      ],
      explanation: 'P(D|+) = (0.90 × 0.01) / (0.90 × 0.01 + 0.10 × 0.99) ≈ 0.083. Base rates pull posteriors sharply.',
    },
    gapHint: {
      topic: 'Conjugate Priors',
      category: 'bridge',
      reason: 'Referenced via [[Conjugate Priors]] with no note yet',
      next: 'Add a short note comparing Beta-Binomial and Normal-Normal updates.',
    },
  },
  {
    id: 'systems',
    label: 'Systems',
    path: 'Systems/MVCC.md',
    knownNotes: ['Transactions', 'WAL'],
    markdown: `# Multi-Version Concurrency Control

Readers never block writers under {{snapshot isolation}}, built on [[Transactions]] and [[Write Skew]].

What creates a dead tuple in Postgres? :: An UPDATE or DELETE leaves an older row version until VACUUM runs.`,
    quiz: {
      prompt: 'Which concurrency anomaly can still occur under standard PostgreSQL Repeatable Read (snapshot isolation)?',
      options: [
        { text: 'Dirty reads of uncommitted rows', correct: false },
        { text: 'Write skew across two disjoint rows', correct: true },
        { text: 'Lost reads from concurrent SELECTs', correct: false },
      ],
      explanation: 'Snapshot isolation prevents dirty/fuzzy reads, but two transactions reading overlapping snapshots can write disjoint rows and violate an invariant.',
    },
    gapHint: {
      topic: 'Write Skew',
      category: 'bridge',
      reason: 'Linked in [[Write Skew]] and flagged in recent coding chat',
      next: 'Contrast snapshot isolation with serializable (SSI) locking.',
    },
  },
  {
    id: 'algorithms',
    label: 'Algorithms',
    path: 'CS/Dijkstra.md',
    knownNotes: ['Priority Queue', 'BFS'],
    markdown: `# Dijkstra's Algorithm

Greedy shortest paths using a [[Priority Queue]] — breaks on [[Negative Cycles]].

Time complexity with a binary heap? :: O((V + E) log V)

When a node is popped, its distance is {{finalized}} for non-negative edge weights.`,
    quiz: {
      prompt: 'Why does Dijkstra fail when a graph contains negative edge weights?',
      options: [
        { text: 'A binary heap cannot store negative integers', correct: false },
        { text: 'A popped vertex might later be reached cheaper through a negative edge', correct: true },
        { text: 'Visited vertices create an infinite loop on positive cycles', correct: false },
      ],
      explanation: 'The greedy invariant assumes extending any path can never shrink its total cost.',
    },
    gapHint: {
      topic: 'Negative Cycles',
      category: 'verify',
      reason: 'Referenced via [[Negative Cycles]] — add Bellman-Ford comparison',
      next: 'Write one card explaining how Bellman-Ford detects negative cycles.',
    },
  },
];

export interface ParsedPreview {
  cards: ParsedNoteCard[];
  links: Array<{ target: string; resolved: boolean }>;
}

export function parseDemoMarkdown(markdown: string, knownNotes: readonly string[]): ParsedPreview {
  const knownSet = new Set(knownNotes.map((n) => n.trim().toLowerCase()));
  const cards = parseNoteCards(markdown);
  const seenLinks = new Set<string>();
  const links: Array<{ target: string; resolved: boolean }> = [];
  for (const ref of parseWikilinks(markdown)) {
    const key = ref.target.trim().toLowerCase();
    if (!key || seenLinks.has(key)) continue;
    seenLinks.add(key);
    links.push({ target: ref.target, resolved: knownSet.has(key) });
  }
  return { cards, links };
}

/** Formats a parsed cloze sentence with either hidden blanks or revealed answers. */
export function renderClozeParts(text: string): Array<{ value: string; isBlank: boolean; hint?: string }> {
  const parts: Array<{ value: string; isBlank: boolean; hint?: string }> = [];
  const re = /\{\{([^}]+)\}\}/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      parts.push({ value: text.slice(last, match.index), isBlank: false });
    }
    const inner = match[1].trim();
    const segments = inner.split('::');
    if (segments.length >= 2 && /^(?:c?\d+)$/i.test(segments[0].trim())) {
      parts.push({ value: segments[1].trim(), isBlank: true, hint: segments[2]?.trim() });
    } else {
      parts.push({ value: inner, isBlank: true });
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ value: text.slice(last), isBlank: false });
  return parts;
}
