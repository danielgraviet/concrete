/**
 * `GET /v1/notes/{path}/context` — everything an agent needs to understand a
 * note in one response: frontmatter, headings, outgoing links (resolved),
 * backlinks, embedded flashcards, per-card review state (FSRS), and — for
 * quiz notes — the quiz structure and enrollment.
 *
 * Schema parsing is imported from the app itself (frontmatter, wikilinks,
 * card syntax, srs shards), so this endpoint and the UI cannot disagree
 * about what a note contains.
 */

import { splitFrontmatter } from "../../../src/meta/frontmatter";
import { normalizeNoteKey, parseWikilinks, resolveWikilink } from "../../../src/graph/wikilinks";
import { classifyLines, frontmatterEnd } from "../../../src/learn/parseNoteCards";
import { cardsFromNote, cardsFromQuiz } from "../../../src/learn/buildCards";
import { shardOf } from "../../../src/learn/srsShards";
import type { ReviewCard, SchedState, StoredCard } from "../../../src/learn/types";
import { parseQuizMarkdown } from "../../../src/quiz/parseQuizMarkdown";
import type { QuestionType } from "../../../src/quiz/types";
import { ensureMdExtension } from "../../../src/backend/cloud/paths";
import { MANIFEST_FILE, parseManifest, readCards, shardFile, type SrsManifest } from "./study";

export interface ContextDeps {
  /** Every note with body, sorted by path (one collection listing). */
  readAllNotes(): Promise<Array<{ path: string; body: string; updatedAt?: string; size?: number }>>;
  /** Stored text for an app-data key (`.vault/...`), or null. */
  readData(key: string): Promise<string | null>;
  now(): number;
}

export interface Heading {
  level: number;
  text: string;
  /** 0-based line in the raw markdown. */
  line: number;
}

export interface OutgoingLink {
  target: string;
  alias: string | null;
  /** Existing note path when the link resolves, else null (dangling). */
  resolvedPath: string | null;
}

export interface Backlink {
  path: string;
  line: number;
  snippet: string;
}

export interface ContextCard {
  id: string;
  kind: "basic" | "cloze" | "mcq";
  /** Front text (basic), block text (cloze) or prompt (mcq). */
  preview: string;
  line: number;
  /** True when this card is in the review rotation (see `isActive` in the app). */
  active: boolean;
  inReview: boolean;
  dueIso: string | null;
  state: number | null;
  reps: number | null;
  lapses: number | null;
  orphaned: boolean;
}

export interface ContextReview {
  cardCount: number;
  inReview: number;
  due: number;
  newCards: number;
  nextDueIso: string | null;
  cards: ContextCard[];
}

export interface QuizSummary {
  questionCount: number | null;
  types: Partial<Record<QuestionType, number>> | null;
  rubric: string | null;
  /** The note path this quiz was generated from (frontmatter `source`). */
  source: string | null;
  /** Whether every question is in the review rotation (app's quiz toggle). */
  enabled: boolean;
  parseError: boolean;
}

export interface RelatedQuiz {
  path: string;
  enabled: boolean;
}

export interface NoteContext {
  path: string;
  title: string;
  updatedAt: string | null;
  size: number | null;
  frontmatter: Record<string, unknown>;
  headings: Heading[];
  outgoingLinks: OutgoingLink[];
  backlinks: Backlink[];
  cards: ContextReview;
  quiz: QuizSummary | null;
  relatedQuizzes: RelatedQuiz[];
}

/** Build the full context for the note at `requestedPath` (null when missing). */
export async function buildNoteContext(
  deps: ContextDeps,
  requestedPath: string,
): Promise<NoteContext | null> {
  const notes = await deps.readAllNotes();
  // Exact path, then `+.md` when the extension was omitted, then case-insensitive title match.
  const note =
    notes.find((n) => n.path === requestedPath) ??
    (/\.md$/i.test(requestedPath)
      ? undefined
      : notes.find((n) => n.path === ensureMdExtension(requestedPath))) ??
    notes.find((n) => normalizeNoteKey(n.path) === normalizeNoteKey(requestedPath));
  if (!note) return null;

  const { frontmatter, body } = splitFrontmatter(note.body);
  const title = typeof frontmatter.title === "string" && frontmatter.title.trim()
    ? frontmatter.title.trim()
    : (note.path.split("/").pop() ?? note.path).replace(/\.md$/i, "");

  // Link resolution set: every note's path + frontmatter title, parsed once.
  const parsedNotes = notes.map((n) => {
    const fm = splitFrontmatter(n.body).frontmatter;
    return {
      path: n.path,
      body: n.body,
      title: typeof fm.title === "string" ? fm.title : undefined,
      type: fm.type,
      source: fm.source,
    };
  });
  const linkTargets = parsedNotes.map((n) => ({ path: n.path, ...(n.title ? { title: n.title } : {}) }));

  const outgoing: OutgoingLink[] = parseWikilinks(body).map((ref) => ({
    target: ref.target,
    alias: ref.alias ?? null,
    resolvedPath: resolveWikilink(ref.target, linkTargets),
  }));

  const backlinks: Backlink[] = [];
  for (const other of parsedNotes) {
    if (other.path === note.path) continue;
    if (!other.body.includes("[[")) continue;
    const { body: otherMain } = splitFrontmatter(other.body);
    let hit: Backlink | null = null;
    const lines = otherMain.replace(/\r\n?/g, "\n").split("\n");
    for (let i = 0; i < lines.length && !hit; i += 1) {
      if (!lines[i].includes("[[")) continue;
      for (const ref of parseWikilinks(lines[i])) {
        if (resolveWikilink(ref.target, linkTargets) === note.path) {
          hit = { path: other.path, line: i, snippet: previewOf(lines[i]) };
          break;
        }
      }
    }
    if (hit) backlinks.push(hit);
  }

  const isQuiz = frontmatter.type === "quiz";
  const cards: ReviewCard[] = isQuiz
    ? safeQuizCards(note.path, note.body)
    : cardsFromNote(note.path, note.body);

  const manifest = parseManifest(await deps.readData(MANIFEST_FILE));
  const stored = cards.length
    ? await readCards([...new Set(cards.map((card) => shardOf(card.id)))], (i) => deps.readData(shardFile(i)))
    : new Map<string, StoredCard>();

  return {
    path: note.path,
    title,
    updatedAt: note.updatedAt ?? null,
    size: note.size ?? null,
    frontmatter,
    headings: headingsOf(note.body),
    outgoingLinks: outgoing,
    backlinks,
    cards: reviewOf(cards, stored, manifest, deps.now()),
    quiz: isQuiz ? quizSummary(note.body, frontmatter, manifest, note.path) : null,
    relatedQuizzes: isQuiz ? [] : relatedQuizzes(parsedNotes, note.path, manifest),
  };
}

// ── Review state join ────────────────────────────────────────────────────────

function reviewOf(
  cards: ReviewCard[],
  stored: Map<string, StoredCard>,
  manifest: SrsManifest | null,
  now: number,
): ContextReview {
  const enabled = (path: string) => manifest?.quizzes?.[path]?.enabled === true;
  const contextCards: ContextCard[] = cards.map((card) => {
    const record = stored.get(card.id);
    const active = card.source.origin !== "quiz"
      || enabled(card.source.path)
      || record?.enrolled === true
      || Boolean(record?.sched);
    const sched: SchedState | undefined = record?.sched;
    const inReview = active && Boolean(sched) && sched!.state !== 0;
    return {
      id: card.id,
      kind: card.kind,
      preview: cardPreview(card),
      line: card.source.line,
      active,
      inReview,
      dueIso: sched ? new Date(sched.due).toISOString() : null,
      state: sched ? sched.state : null,
      reps: sched ? sched.reps : null,
      lapses: sched ? sched.lapses : null,
      orphaned: Boolean(record?.orphanedAt),
    };
  });
  const futureDue = contextCards
    .filter((card) => card.inReview && card.dueIso !== null && Date.parse(card.dueIso) > now)
    .map((card) => Date.parse(card.dueIso as string));
  return {
    cardCount: contextCards.length,
    inReview: contextCards.filter((card) => card.inReview).length,
    due: contextCards.filter((card) => card.inReview && card.dueIso !== null && Date.parse(card.dueIso) <= now).length,
    newCards: contextCards.filter((card) => !card.inReview).length,
    nextDueIso: futureDue.length ? new Date(Math.min(...futureDue)).toISOString() : null,
    cards: contextCards,
  };
}

function cardPreview(card: ReviewCard): string {
  if (card.kind === "basic") return card.front;
  if (card.kind === "cloze") return card.text;
  return card.question.prompt;
}

// ── Quiz notes ───────────────────────────────────────────────────────────────

function safeQuizCards(path: string, body: string): ReviewCard[] {
  try {
    return cardsFromQuiz(path, body);
  } catch {
    return [];
  }
}

function quizSummary(
  body: string,
  frontmatter: Record<string, unknown>,
  manifest: SrsManifest | null,
  path: string,
): QuizSummary {
  const rubric = typeof frontmatter.rubric === "string" ? frontmatter.rubric : null;
  const source = sourceOf(frontmatter);
  const enabled = manifest?.quizzes?.[path]?.enabled === true;
  try {
    const doc = parseQuizMarkdown(body);
    const types: Partial<Record<QuestionType, number>> = {};
    for (const question of doc.questions) types[question.type] = (types[question.type] ?? 0) + 1;
    return { questionCount: doc.questions.length, types, rubric, source, enabled, parseError: false };
  } catch {
    return { questionCount: null, types: null, rubric, source, enabled, parseError: true };
  }
}

/** The frontmatter `source` as a single path when it is one. */
function sourceOf(frontmatter: Record<string, unknown>): string | null {
  const source = frontmatter.source;
  if (typeof source === "string") return source.trim() || null;
  return null;
}

function relatedQuizzes(
  notes: Array<{ path: string; type: unknown; source: unknown }>,
  path: string,
  manifest: SrsManifest | null,
): RelatedQuiz[] {
  const out: RelatedQuiz[] = [];
  for (const note of notes) {
    if (note.path === path) continue;
    if (note.type !== "quiz") continue;
    const source = note.source;
    const sources = Array.isArray(source) ? source.filter((s): s is string => typeof s === "string") : [];
    if (!(typeof source === "string" && source === path) && !sources.includes(path)) continue;
    out.push({ path: note.path, enabled: manifest?.quizzes?.[note.path]?.enabled === true });
  }
  return out;
}

// ── Headings ─────────────────────────────────────────────────────────────────

function headingsOf(markdown: string): Heading[] {
  const raw = markdown.replace(/\r\n?/g, "\n").split("\n");
  const lines = classifyLines(raw, frontmatterEnd(raw));
  const out: Heading[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].code) continue;
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i].text);
    if (!match) continue;
    out.push({ level: match[1].length, text: match[2].trim(), line: i });
  }
  return out;
}

/** One-line preview of a backlink line. */
function previewOf(line: string): string {
  const text = line.replace(/\s+/g, " ").trim();
  return text.length > 140 ? `${text.slice(0, 140)}…` : text;
}
