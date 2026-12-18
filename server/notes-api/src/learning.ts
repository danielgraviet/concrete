/**
 * Deterministic knowledge-gap & learning brief engine.
 *
 * Scans the vault using Concrete's own parsers (frontmatter, wikilinks,
 * note-native cards, quiz cards, AND app-made linked cards from
 * `.vault/cards-v2-*`), joins FSRS review state from `.vault/srs-v2-*`,
 * folds in cross-agent signals from `.vault/learning-signals.json`, and
 * materializes a compact brief in `.vault/learning-brief.json`.
 *
 * Aligns with docs/LEARNING_POLICY_VISION.md: deterministic state & gap
 * ranking live here; LLMs consume the compact brief to explain, tutor, and
 * generate targeted drills rather than guessing from a raw vault dump.
 */

import { splitFrontmatter } from "../../../src/meta/frontmatter";
import { normalizeNoteKey, parseWikilinks, resolveWikilink } from "../../../src/graph/wikilinks";
import { cardsFromNote, cardsFromQuiz, draftsFromLinkedCards, withIds } from "../../../src/learn/buildCards";
import { CARDS_MANIFEST_FILE, cardsShardFile } from "../../../src/learn/cardShards";
import type { LinkedCard } from "../../../src/learn/LinkedCards";
import { shardOf } from "../../../src/learn/srsShards";
import type { ReviewCard, StoredCard } from "../../../src/learn/types";
import { MANIFEST_FILE, parseManifest, readCards, shardCount, shardFile, summarizeStudy, type StudySummary } from "./study";
import { normalizeTopicKey, parseSignalsFile, SIGNALS_FILE, type LearningSignal } from "./signals";

export const BRIEF_CACHE_FILE = ".vault/learning-brief.json";
const BRIEF_CACHE_TTL_MS = 10 * 60_000; // 10 minutes unless vault/signals fingerprint changes
const DAY_MS = 86_400_000;
const MIN_WORDS_FOR_UNCARDED = 40;
const STALE_NOTE_DAYS = 30;
const OVERDUE_FRAGILE_DAYS = 3;

export type GapCategory = "revisit" | "bridge" | "verify" | "frontier";

export interface GapCardStats {
  total: number;
  inReview: number;
  due: number;
  lapses: number;
  fragile: number;
}

export interface GapItem {
  id: string;
  category: GapCategory;
  topic: string;
  score: number;
  reasons: string[];
  notePaths: string[];
  suggestedAction: string;
  signalCount: number;
  cardStats?: GapCardStats;
  lastSeenAt: string | null;
}

export interface StrongArea {
  topic: string;
  notePath: string;
  cards: number;
  totalReps: number;
  avgStabilityDays: number;
}

export interface BriefStats {
  notes: number;
  folders: number;
  totalCards: number;
  linkedCards: number;
  dueNow: number;
  fragileCards: number;
  unresolvedLinks: number;
  uncardedNotes: number;
  orphanNotes: number;
  activeSignals: number;
  study: StudySummary;
}

export interface LearningBrief {
  version: 1;
  generatedAt: string;
  cached: boolean;
  warning?: string;
  stats: BriefStats;
  revisit: GapItem[];
  bridge: GapItem[];
  verify: GapItem[];
  frontier: GapItem[];
  strongAreas: StrongArea[];
  recentSignals: LearningSignal[];
}

interface CachedBriefPayload {
  version: 1;
  generatedAt: string;
  fingerprint: string;
  gaps: GapItem[];
  strongAreas: StrongArea[];
  stats: BriefStats;
  recentSignals: LearningSignal[];
}

export interface LearningDeps {
  listTree(): Promise<{ notes: Array<{ path: string; updatedAt: string; size: number }>; folders: string[] }>;
  readAllNotes(): Promise<Array<{ path: string; body: string; updatedAt?: string; size?: number }>>;
  readData(key: string): Promise<string | null>;
  writeData(key: string, text: string): Promise<void>;
  now(): number;
}

// ── Public entry points ──────────────────────────────────────────────────────

export async function getLearningBrief(
  deps: LearningDeps,
  opts: { refresh?: boolean; limitPerCategory?: number } = {},
): Promise<LearningBrief> {
  const limit = clampInt(opts.limitPerCategory, 5, 1, 25);
  const computed = await computeOrLoad(deps, Boolean(opts.refresh));
  return {
    version: 1,
    generatedAt: computed.payload.generatedAt,
    cached: computed.cached,
    ...(computed.warning && { warning: computed.warning }),
    stats: computed.payload.stats,
    revisit: computed.payload.gaps.filter((g) => g.category === "revisit").slice(0, limit),
    bridge: computed.payload.gaps.filter((g) => g.category === "bridge").slice(0, limit),
    verify: computed.payload.gaps.filter((g) => g.category === "verify").slice(0, limit),
    frontier: computed.payload.gaps.filter((g) => g.category === "frontier").slice(0, limit),
    strongAreas: computed.payload.strongAreas.slice(0, limit),
    recentSignals: computed.payload.recentSignals.slice(0, 10),
  };
}

export async function findKnowledgeGaps(
  deps: LearningDeps,
  opts: { category?: GapCategory | null; limit?: number; refresh?: boolean } = {},
): Promise<{ generatedAt: string; cached: boolean; warning?: string; total: number; gaps: GapItem[] }> {
  const limit = clampInt(opts.limit, 20, 1, 100);
  const computed = await computeOrLoad(deps, Boolean(opts.refresh));
  const filtered = opts.category
    ? computed.payload.gaps.filter((g) => g.category === opts.category)
    : computed.payload.gaps;
  return {
    generatedAt: computed.payload.generatedAt,
    cached: computed.cached,
    ...(computed.warning && { warning: computed.warning }),
    total: filtered.length,
    gaps: filtered.slice(0, limit),
  };
}

/** Compact Markdown rendering suitable for web chats without tool support. */
export function renderBriefMarkdown(brief: LearningBrief): string {
  const lines: string[] = [];
  const s = brief.stats;
  lines.push("# Concrete Learning Brief");
  if (brief.warning) lines.push(brief.warning);
  lines.push(`Generated: ${brief.generatedAt}`);
  lines.push("");
  lines.push(
    `**Snapshot:** ${s.notes} notes · ${s.totalCards} cards (${s.linkedCards} linked) · ` +
    `${s.dueNow} due · ${s.fragileCards} fragile · ${s.unresolvedLinks} broken links · ` +
    `${s.uncardedNotes} uncarded notes · ${s.activeSignals} active signals · ` +
    `streak ${s.study.streakDays}d (${s.study.totalReviews} reviews)`,
  );
  const section = (title: string, items: GapItem[]) => {
    lines.push("");
    lines.push(`## ${title}`);
    if (items.length === 0) {
      lines.push("- None right now.");
      return;
    }
    for (const item of items) {
      const notes = item.notePaths.length ? ` (${item.notePaths.join(", ")})` : "";
      lines.push(`- **${item.topic}** [score ${item.score}]${notes}`);
      lines.push(`  - Why: ${item.reasons.join("; ")}`);
      lines.push(`  - Next: ${item.suggestedAction}`);
    }
  };
  section("Revisit Now", brief.revisit);
  section("Bridge the Gap", brief.bridge);
  section("Verify Understanding", brief.verify);
  section("Next Frontier", brief.frontier);
  if (brief.strongAreas.length > 0) {
    lines.push("");
    lines.push("## Strong Areas");
    for (const area of brief.strongAreas) {
      lines.push(`- **${area.topic}** (${area.notePath}) — ${area.cards} cards, ${area.totalReps} reps, ~${area.avgStabilityDays}d stability`);
    }
  }
  if (brief.recentSignals.length > 0) {
    lines.push("");
    lines.push("## Recent Cross-Agent Signals");
    for (const sig of brief.recentSignals) {
      lines.push(`- [${sig.source}/${sig.kind}] **${sig.topic}**: ${sig.summary}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

// ── Cache coordination ───────────────────────────────────────────────────────

async function computeOrLoad(
  deps: LearningDeps,
  forceRefresh: boolean,
): Promise<{ payload: CachedBriefPayload; cached: boolean; warning?: string }> {
  const now = deps.now();
  const [tree, manifestRaw, signalsRaw, cachedRaw] = await Promise.all([
    deps.listTree(),
    deps.readData(MANIFEST_FILE),
    deps.readData(SIGNALS_FILE),
    forceRefresh ? Promise.resolve(null) : deps.readData(BRIEF_CACHE_FILE),
  ]);
  const manifest = parseManifest(manifestRaw);
  const signalsFile = parseSignalsFile(signalsRaw);
  const fingerprint = computeFingerprint(tree.notes, manifestRaw, signalsFile.updatedAt, signalsFile.signals.length);

  if (!forceRefresh && cachedRaw) {
    const parsed = parseCachedBrief(cachedRaw);
    if (parsed && parsed.fingerprint === fingerprint && now - Date.parse(parsed.generatedAt) < BRIEF_CACHE_TTL_MS) {
      return { payload: parsed, cached: true };
    }
  }

  const notes = await deps.readAllNotes();
  const linkedCards = await readLinkedCards(deps.readData);
  const payload = await analyzeVault({
    tree,
    notes,
    linkedCards,
    manifest,
    signals: signalsFile.signals,
    readData: deps.readData,
    fingerprint,
    now,
  });
  try {
    await deps.writeData(BRIEF_CACHE_FILE, JSON.stringify(payload));
  } catch {
    return { payload, cached: false, warning: "Computed successfully, but the brief could not be cached." };
  }
  return { payload, cached: false };
}

function computeFingerprint(
  notes: Array<{ path: string; updatedAt: string; size: number }>,
  manifestRaw: string | null,
  signalsUpdatedAt: string,
  signalsCount: number,
): string {
  let maxUpdated = "";
  let totalSize = 0;
  for (const n of notes) {
    if (n.updatedAt > maxUpdated) maxUpdated = n.updatedAt;
    totalSize += n.size || 0;
  }
  const mLen = manifestRaw ? manifestRaw.length : 0;
  const mHash = manifestRaw ? simpleHash(manifestRaw) : "0";
  return `${notes.length}:${totalSize}:${maxUpdated}:${mLen}:${mHash}:${signalsCount}:${signalsUpdatedAt}`;
}

function parseCachedBrief(raw: string): CachedBriefPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CachedBriefPayload>;
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.generatedAt === "string" &&
      typeof parsed.fingerprint === "string" &&
      Array.isArray(parsed.gaps) &&
      Array.isArray(parsed.strongAreas) &&
      parsed.stats &&
      Array.isArray(parsed.recentSignals)
    ) {
      return parsed as CachedBriefPayload;
    }
    return null;
  } catch {
    return null;
  }
}

// ── Linked card loader ───────────────────────────────────────────────────────

async function readLinkedCards(readData: (key: string) => Promise<string | null>): Promise<LinkedCard[]> {
  const manifestRaw = await readData(CARDS_MANIFEST_FILE);
  if (!manifestRaw) return [];
  let shards = 64;
  try {
    const parsed = JSON.parse(manifestRaw) as { shards?: number };
    if (typeof parsed.shards === "number" && parsed.shards > 0) shards = parsed.shards;
  } catch {
    return [];
  }
  const raws = await Promise.all(
    Array.from({ length: shards }, (_, i) => readData(cardsShardFile(i))),
  );
  const items: Array<{ seq: number; card: LinkedCard }> = [];
  for (const raw of raws) {
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { cards?: Array<{ seq?: number; card?: LinkedCard }> };
      if (!Array.isArray(parsed.cards)) continue;
      for (const entry of parsed.cards) {
        if (entry?.card && typeof entry.card.uid === "string" && typeof entry.card.path === "string") {
          items.push({ seq: typeof entry.seq === "number" ? entry.seq : 0, card: entry.card });
        }
      }
    } catch {
      // Skip malformed shard so brief generation stays resilient.
    }
  }
  items.sort((a, b) => a.seq - b.seq);
  return items.map((entry) => entry.card);
}

// ── Core deterministic analyzer ──────────────────────────────────────────────

async function analyzeVault(input: {
  tree: { notes: Array<{ path: string; updatedAt: string; size: number }>; folders: string[] };
  notes: Array<{ path: string; body: string; updatedAt?: string; size?: number }>;
  linkedCards: LinkedCard[];
  manifest: ReturnType<typeof parseManifest>;
  signals: LearningSignal[];
  readData: (key: string) => Promise<string | null>;
  fingerprint: string;
  now: number;
}): Promise<CachedBriefPayload> {
  const { tree, notes, linkedCards, manifest, signals, readData, fingerprint, now } = input;

  // 1. Parse note metadata, quiz relationships, and wikilink targets once.
  const parsedNotes = notes.map((note) => {
    const { frontmatter, body } = splitFrontmatter(note.body);
    const title = typeof frontmatter.title === "string" && frontmatter.title.trim()
      ? frontmatter.title.trim()
      : (note.path.split("/").pop() ?? note.path).replace(/\.md$/i, "");
    return {
      path: note.path,
      title,
      body,
      rawBody: note.body,
      updatedAt: note.updatedAt ?? "",
      frontmatter,
      isQuiz: frontmatter.type === "quiz",
      source: frontmatter.source,
      words: countWords(body),
    };
  });
  const linkTargets = parsedNotes.map((n) => ({ path: n.path, title: n.title }));
  const noteByPath = new Map(parsedNotes.map((n) => [n.path, n]));

  // Track outgoing links, backlinks, unresolved wikilinks, and related quizzes.
  const resolvedOutCount = new Map<string, number>();
  const backlinkCount = new Map<string, number>();
  const quizzesBySource = new Map<string, number>();
  const unresolved = new Map<string, { topic: string; sources: Set<string>; occurrences: number }>();

  for (const n of parsedNotes) {
    if (n.isQuiz) {
      const sources = Array.isArray(n.source)
        ? n.source.filter((s): s is string => typeof s === "string")
        : typeof n.source === "string"
          ? [n.source]
          : [];
      for (const src of sources) {
        quizzesBySource.set(src, (quizzesBySource.get(src) ?? 0) + 1);
      }
      continue;
    }
    const refs = parseWikilinks(n.body);
    for (const ref of refs) {
      const resolved = resolveWikilink(ref.target, linkTargets);
      if (resolved) {
        if (resolved !== n.path) {
          resolvedOutCount.set(n.path, (resolvedOutCount.get(n.path) ?? 0) + 1);
          backlinkCount.set(resolved, (backlinkCount.get(resolved) ?? 0) + 1);
        }
      } else {
        const key = normalizeNoteKey(ref.target);
        if (!key) continue;
        const entry = unresolved.get(key) ?? { topic: ref.target.trim(), sources: new Set<string>(), occurrences: 0 };
        entry.sources.add(n.path);
        entry.occurrences += 1;
        unresolved.set(key, entry);
      }
    }
  }

  // 2. Collect ALL review cards: note-native + quiz + linked.
  const cardsByPath = new Map<string, ReviewCard[]>();
  const addCard = (card: ReviewCard) => {
    const arr = cardsByPath.get(card.source.path) ?? [];
    arr.push(card);
    cardsByPath.set(card.source.path, arr);
  };
  const allCards: ReviewCard[] = [];
  for (const n of parsedNotes) {
    const noteCards = n.isQuiz ? safeQuizCards(n.path, n.rawBody) : cardsFromNote(n.path, n.rawBody);
    for (const card of noteCards) {
      allCards.push(card);
      addCard(card);
    }
  }
  const linkedReviewCards = linkedCards.length ? withIds(draftsFromLinkedCards(linkedCards)) : [];
  for (const card of linkedReviewCards) {
    allCards.push(card);
    addCard(card);
  }

  // 3. Join FSRS state from only the shards referenced by those cards.
  const sCount = shardCount(manifest);
  const shardIndices = [...new Set(allCards.map((c) => shardOf(c.id, sCount)))];
  const stored: Map<string, StoredCard> = shardIndices.length
    ? await readCards(shardIndices, (i) => readData(shardFile(i)))
    : new Map();

  // 4. Aggregate external cross-agent signals by normalized topic.
  const signalSummary = summarizeSignals(signals);

  // 5. Build gaps & strong areas.
  const gaps: GapItem[] = [];
  const strongAreas: StrongArea[] = [];
  let dueNowTotal = 0;
  let fragileCardsTotal = 0;
  let uncardedNotes = 0;
  let orphanNotes = 0;

  for (const n of parsedNotes) {
    if (n.isQuiz) continue;
    const cards = cardsByPath.get(n.path) ?? [];
    const stats = computeCardStats(cards, stored, manifest, now);
    dueNowTotal += stats.due;
    fragileCardsTotal += stats.fragile;

    const noteSignals = findMatchingSignals(signalSummary, n.title, n.path);
    const quizCount = quizzesBySource.get(n.path) ?? 0;

    // 5a. Strong areas (high mastery, low fragility — so LLMs don't over-teach them).
    if (stats.inReview >= 1 && stats.fragile === 0 && stats.lapses === 0 && stats.totalReps >= 2) {
      strongAreas.push({
        topic: n.title,
        notePath: n.path,
        cards: stats.inReview,
        totalReps: stats.totalReps,
        avgStabilityDays: Math.round(stats.avgStability * 10) / 10,
      });
    }

    // 5b. Revisit: fragile / high-lapse / significantly overdue cards.
    const isStale = Boolean(n.updatedAt && now - Date.parse(n.updatedAt) > STALE_NOTE_DAYS * DAY_MS);
    if (stats.fragile > 0 || (stats.due > 0 && isStale)) {
      const reasons: string[] = [];
      if (stats.lapses > 0) reasons.push(`${stats.lapses} card lapse${stats.lapses === 1 ? "" : "s"}`);
      if (stats.relearning > 0) reasons.push(`${stats.relearning} card${stats.relearning === 1 ? "" : "s"} in relearning`);
      if (stats.due > 0) reasons.push(`${stats.due} card${stats.due === 1 ? "" : "s"} due now`);
      if (stats.lowStability > 0) reasons.push(`${stats.lowStability} low-stability card${stats.lowStability === 1 ? "" : "s"}`);
      if (isStale && stats.due > 0) reasons.push(`note untouched for >${STALE_NOTE_DAYS}d`);
      if (noteSignals.openCount > 0) reasons.push(`${noteSignals.openCount} cross-agent confusion/gap signal${noteSignals.openCount === 1 ? "" : "s"}`);
      const score = clampScore(
        35 +
        stats.fragile * 15 +
        stats.lapses * 6 +
        stats.due * 4 +
        (isStale ? 8 : 0) +
        noteSignals.boost,
      );
      gaps.push({
        id: `revisit:${n.path}`,
        category: "revisit",
        topic: n.title,
        score,
        reasons,
        notePaths: [n.path],
        suggestedAction: `Review due/fragile cards for "${n.title}" and test recall with a fresh application question.`,
        signalCount: noteSignals.openCount,
        cardStats: {
          total: stats.total,
          inReview: stats.inReview,
          due: stats.due,
          lapses: stats.lapses,
          fragile: stats.fragile,
        },
        lastSeenAt: latestIso(noteSignals.lastSeenAt, n.updatedAt || null),
      });
    }

    // 5c. Verify: substantive notes with zero cards and no quizzes.
    if (n.words >= MIN_WORDS_FOR_UNCARDED && stats.total === 0 && quizCount === 0) {
      uncardedNotes += 1;
      const reasons = [`${n.words} words with 0 flashcards and no linked quiz`];
      if (noteSignals.openCount > 0) {
        reasons.push(`${noteSignals.openCount} cross-agent signal${noteSignals.openCount === 1 ? "" : "s"}`);
      }
      gaps.push({
        id: `verify:${n.path}`,
        category: "verify",
        topic: n.title,
        score: clampScore(30 + Math.min(25, Math.floor(n.words / 40) * 3) + noteSignals.boost),
        reasons,
        notePaths: [n.path],
        suggestedAction: `Generate 2–3 recall or application cards (or a short quiz) from "${n.path}".`,
        signalCount: noteSignals.openCount,
        lastSeenAt: latestIso(noteSignals.lastSeenAt, n.updatedAt || null),
      });
    }

    // 5d. Frontier: isolated/orphan notes needing graph connections.
    const outLinks = resolvedOutCount.get(n.path) ?? 0;
    const inLinks = backlinkCount.get(n.path) ?? 0;
    if (parsedNotes.length >= 2 && outLinks === 0 && inLinks === 0) {
      orphanNotes += 1;
      gaps.push({
        id: `frontier:orphan:${n.path}`,
        category: "frontier",
        topic: n.title,
        score: clampScore(20 + noteSignals.boost),
        reasons: ["No resolved outgoing links or backlinks to the rest of your vault"],
        notePaths: [n.path],
        suggestedAction: `Connect "${n.title}" to related prerequisite or downstream concepts via [[wikilinks]].`,
        signalCount: noteSignals.openCount,
        lastSeenAt: latestIso(noteSignals.lastSeenAt, n.updatedAt || null),
      });
    }
  }

  // 5e. Bridge: unresolved [[wikilinks]] (explicitly referenced, missing note).
  const coveredSignalTopics = new Set<string>();
  for (const [key, entry] of unresolved) {
    const matched = signalSummary.get(normalizeTopicKey(entry.topic));
    if (matched) coveredSignalTopics.add(normalizeTopicKey(entry.topic));
    const sources = [...entry.sources].sort();
    const reasons = [
      `Referenced ${entry.occurrences}× via [[${entry.topic}]] with no matching note (${sources.slice(0, 3).join(", ")}${sources.length > 3 ? ", …" : ""})`,
    ];
    if (matched && matched.openCount > 0) {
      reasons.push(`${matched.openCount} cross-agent signal${matched.openCount === 1 ? "" : "s"} mentioning this topic`);
    }
    gaps.push({
      id: `bridge:link:${key}`,
      category: "bridge",
      topic: entry.topic,
      score: clampScore(42 + entry.occurrences * 10 + sources.length * 6 + (matched?.boost ?? 0)),
      reasons,
      notePaths: sources,
      suggestedAction: `Create a concise note for "${entry.topic}" covering definition, intuition, and an example.`,
      signalCount: matched?.openCount ?? 0,
      lastSeenAt: matched?.lastSeenAt ?? null,
    });
  }

  // 5f. Signals that don't correspond to an existing note or broken wikilink.
  const existingNoteKeys = new Set(parsedNotes.map((n) => normalizeTopicKey(n.title)));
  const existingPathKeys = new Set(parsedNotes.map((n) => n.path));
  for (const [topicKey, agg] of signalSummary) {
    if (agg.openCount === 0) continue;
    if (coveredSignalTopics.has(topicKey)) continue;
    const matchedNote = agg.notePaths.find((p) => existingPathKeys.has(p));
    if (existingNoteKeys.has(topicKey) || matchedNote) continue;
    const category: GapCategory = agg.hasWorkContextOnly ? "frontier" : "bridge";
    const sourcesList = [...agg.sources].sort();
    gaps.push({
      id: `${category}:signal:${topicKey}`,
      category,
      topic: agg.displayTopic,
      score: clampScore(38 + agg.boost + agg.openCount * 5),
      reasons: [
        `${agg.openCount} signal${agg.openCount === 1 ? "" : "s"} from ${sourcesList.join(", ")}: ${agg.latestSummary}`,
      ],
      notePaths: agg.notePaths.filter((p) => noteByPath.has(p)),
      suggestedAction:
        category === "bridge"
          ? `Study "${agg.displayTopic}" and capture a note + 2 flashcards in Concrete.`
          : `Explore "${agg.displayTopic}" — it surfaced in recent work context outside your current vault.`,
      signalCount: agg.openCount,
      lastSeenAt: agg.lastSeenAt,
    });
  }

  // Sort deterministically: score desc, topic asc.
  gaps.sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic));
  strongAreas.sort((a, b) => b.totalReps - a.totalReps || b.avgStabilityDays - a.avgStabilityDays || a.topic.localeCompare(b.topic));

  const recentSignals = [...signals].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  let activeSignalCount = 0;
  for (const agg of signalSummary.values()) activeSignalCount += agg.openCount;

  return {
    version: 1,
    generatedAt: new Date(now).toISOString(),
    fingerprint,
    gaps,
    strongAreas,
    stats: {
      notes: parsedNotes.length,
      folders: tree.folders.length,
      totalCards: allCards.length,
      linkedCards: linkedReviewCards.length,
      dueNow: dueNowTotal,
      fragileCards: fragileCardsTotal,
      unresolvedLinks: unresolved.size,
      uncardedNotes,
      orphanNotes,
      activeSignals: activeSignalCount,
      study: summarizeStudy(manifest, now),
    },
    recentSignals: recentSignals.slice(0, 25),
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

interface DetailedCardStats extends GapCardStats {
  relearning: number;
  lowStability: number;
  totalReps: number;
  avgStability: number;
}

function computeCardStats(
  cards: ReviewCard[],
  stored: Map<string, StoredCard>,
  manifest: ReturnType<typeof parseManifest>,
  now: number,
): DetailedCardStats {
  let inReview = 0;
  let due = 0;
  let lapses = 0;
  let fragile = 0;
  let relearning = 0;
  let lowStability = 0;
  let totalReps = 0;
  let stabilitySum = 0;
  let stabilityCount = 0;

  for (const card of cards) {
    const rec = stored.get(card.id);
    if (rec?.orphanedAt) continue;
    const enabled = card.source.origin !== "quiz"
      || manifest?.quizzes?.[card.source.path]?.enabled === true
      || rec?.enrolled === true
      || Boolean(rec?.sched);
    const sched = rec?.sched;
    if (!enabled || !sched || sched.state === 0) continue;

    inReview += 1;
    totalReps += sched.reps ?? 0;
    lapses += sched.lapses ?? 0;
    if (typeof sched.stability === "number" && Number.isFinite(sched.stability)) {
      stabilitySum += sched.stability;
      stabilityCount += 1;
    }
    const isDue = sched.due <= now;
    if (isDue) due += 1;
    const severelyOverdue = isDue && (now - sched.due) > OVERDUE_FRAGILE_DAYS * DAY_MS && (sched.scheduled_days ?? 0) >= 1;
    const isRelearning = sched.state === 3;
    const isLowStability = (sched.reps ?? 0) >= 2 && (sched.stability ?? 0) < 2;
    const isHighLapse = (sched.lapses ?? 0) >= 2;
    if (isRelearning) relearning += 1;
    if (isLowStability) lowStability += 1;
    if (isHighLapse || isRelearning || severelyOverdue || isLowStability) {
      fragile += 1;
    }
  }

  return {
    total: cards.length,
    inReview,
    due,
    lapses,
    fragile,
    relearning,
    lowStability,
    totalReps,
    avgStability: stabilityCount > 0 ? stabilitySum / stabilityCount : 0,
  };
}

interface TopicSignalAgg {
  displayTopic: string;
  openCount: number;
  boost: number;
  sources: Set<string>;
  notePaths: string[];
  lastSeenAt: string | null;
  latestSummary: string;
  hasWorkContextOnly: boolean;
}

function summarizeSignals(signals: LearningSignal[]): Map<string, TopicSignalAgg> {
  // Sort oldest → newest so a later `mastered` signal clears prior open signals.
  const ordered = [...signals].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const map = new Map<string, TopicSignalAgg>();
  const kindsSeen = new Map<string, Set<string>>();

  for (const sig of ordered) {
    const key = normalizeTopicKey(sig.topic);
    if (!key) continue;
    if (sig.kind === "mastered") {
      const existing = map.get(key);
      if (existing) {
        existing.openCount = 0;
        existing.boost = 0;
        existing.lastSeenAt = sig.createdAt;
      }
      continue;
    }
    const agg = map.get(key) ?? {
      displayTopic: sig.topic,
      openCount: 0,
      boost: 0,
      sources: new Set<string>(),
      notePaths: [],
      lastSeenAt: null,
      latestSummary: sig.summary,
      hasWorkContextOnly: true,
    };
    const seenSet = kindsSeen.get(key) ?? new Set<string>();
    seenSet.add(sig.kind);
    kindsSeen.set(key, seenSet);

    agg.displayTopic = sig.topic;
    agg.openCount += 1;
    const weight = sig.kind === "confusion" || sig.kind === "gap" ? 12 : sig.kind === "question" ? 8 : 6;
    agg.boost = Math.min(40, agg.boost + weight * sig.severity);
    agg.sources.add(sig.source);
    if (sig.notePath && !agg.notePaths.includes(sig.notePath)) agg.notePaths.push(sig.notePath);
    agg.lastSeenAt = sig.createdAt;
    agg.latestSummary = sig.summary;
    agg.hasWorkContextOnly = [...seenSet].every((k) => k === "work_context" || k === "study_note");
    map.set(key, agg);
  }
  return map;
}

function findMatchingSignals(
  map: Map<string, TopicSignalAgg>,
  title: string,
  path: string,
): { openCount: number; boost: number; lastSeenAt: string | null } {
  const titleKey = normalizeTopicKey(title);
  let openCount = 0;
  let boost = 0;
  let lastSeenAt: string | null = null;
  for (const [key, agg] of map) {
    if (agg.openCount === 0) continue;
    if (key === titleKey || agg.notePaths.includes(path)) {
      openCount += agg.openCount;
      boost = Math.min(40, boost + agg.boost);
      lastSeenAt = latestIso(lastSeenAt, agg.lastSeenAt);
    }
  }
  return { openCount, boost, lastSeenAt };
}

function safeQuizCards(path: string, body: string): ReviewCard[] {
  try {
    return cardsFromQuiz(path, body);
  } catch {
    return [];
  }
}

function countWords(text: string): number {
  const cleaned = text.replace(/```[\s\S]*?```/g, " ").trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

function latestIso(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a >= b ? a : b;
}

function clampScore(value: number): number {
  return Math.max(1, Math.min(100, Math.round(value)));
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function simpleHash(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}
