/**
 * Cross-agent learning signals stored in `.vault/learning-signals.json`.
 *
 * Any agent (ChatGPT, Claude, Codex, Devin, local git scripts) can write back
 * signals via `POST /v1/signals` or the `log_learning_signal` MCP tool so the
 * knowledge-gap engine learns from real chats, PR reviews, and debugging
 * sessions — not just flashcards inside Concrete.
 */

export const SIGNALS_FILE = ".vault/learning-signals.json";
export const MAX_SIGNALS = 1000;

export const SIGNAL_KINDS = [
  "confusion",
  "question",
  "gap",
  "mastered",
  "work_context",
  "study_note",
] as const;

export type SignalKind = (typeof SIGNAL_KINDS)[number];

const SIGNAL_KIND_SET = new Set<string>(SIGNAL_KINDS);

export interface LearningSignal {
  id: string;
  topic: string;
  kind: SignalKind;
  summary: string;
  source: string;
  notePath: string | null;
  /** 1 = low, 2 = medium, 3 = high. */
  severity: 1 | 2 | 3;
  createdAt: string;
}

export interface SignalsFile {
  version: 1;
  updatedAt: string;
  signals: LearningSignal[];
}

export interface SignalsStoreDeps {
  readData(key: string): Promise<string | null>;
  writeData(key: string, text: string): Promise<void>;
  now(): number;
}

export interface NewSignalInput {
  topic: unknown;
  kind?: unknown;
  summary: unknown;
  source?: unknown;
  notePath?: unknown;
  severity?: unknown;
}

export function validateSignalInput(
  input: NewSignalInput,
  nowMs: number,
): { ok: true; signal: LearningSignal } | { ok: false; detail: string } {
  const topic = typeof input.topic === "string" ? input.topic.trim() : "";
  if (!topic || topic.length > 160) {
    return { ok: false, detail: '"topic" must be a non-empty string (≤ 160 chars).' };
  }
  const summary = typeof input.summary === "string" ? input.summary.trim() : "";
  if (!summary || summary.length > 1000) {
    return { ok: false, detail: '"summary" must be a non-empty string (≤ 1000 chars).' };
  }
  const rawKind = typeof input.kind === "string" ? input.kind.trim().toLowerCase() : "gap";
  if (!SIGNAL_KIND_SET.has(rawKind)) {
    return { ok: false, detail: `"kind" must be one of: ${SIGNAL_KINDS.join(", ")}.` };
  }
  const source = typeof input.source === "string" && input.source.trim()
    ? input.source.trim().slice(0, 64)
    : "agent";
  const notePath = typeof input.notePath === "string" && input.notePath.trim()
    ? input.notePath.trim().slice(0, 512)
    : null;
  let severity: 1 | 2 | 3 = 2;
  if (input.severity !== undefined && input.severity !== null) {
    const n = Number(input.severity);
    if (!Number.isInteger(n) || n < 1 || n > 3) {
      return { ok: false, detail: '"severity" must be 1, 2, or 3.' };
    }
    severity = n as 1 | 2 | 3;
  }
  return {
    ok: true,
    signal: {
      id: newSignalId(),
      topic,
      kind: rawKind as SignalKind,
      summary,
      source,
      notePath,
      severity,
      createdAt: new Date(nowMs).toISOString(),
    },
  };
}

export function parseSignalsFile(raw: string | null): SignalsFile {
  if (!raw) return { version: 1, updatedAt: "", signals: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<SignalsFile>;
    if (!parsed || !Array.isArray(parsed.signals)) {
      return { version: 1, updatedAt: "", signals: [] };
    }
    const signals: LearningSignal[] = parsed.signals
      .filter((s): s is LearningSignal => Boolean(s && typeof s === "object" && typeof s.id === "string" && typeof s.topic === "string"))
      .map((s) => {
        const severity: 1 | 2 | 3 = s.severity === 1 || s.severity === 3 ? s.severity : 2;
        return {
          id: s.id,
          topic: s.topic,
          kind: SIGNAL_KIND_SET.has(s.kind) ? s.kind : "gap",
          summary: typeof s.summary === "string" ? s.summary : "",
          source: typeof s.source === "string" ? s.source : "agent",
          notePath: typeof s.notePath === "string" && s.notePath ? s.notePath : null,
          severity,
          createdAt: typeof s.createdAt === "string" ? s.createdAt : "",
        };
      });
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      signals,
    };
  } catch {
    return { version: 1, updatedAt: "", signals: [] };
  }
}

export async function listSignals(
  deps: Pick<SignalsStoreDeps, "readData">,
  filters: { topic?: string; kind?: string; source?: string; limit?: number } = {},
): Promise<{ signals: LearningSignal[]; total: number; updatedAt: string }> {
  const file = parseSignalsFile(await deps.readData(SIGNALS_FILE));
  const topicQ = filters.topic?.trim().toLowerCase() ?? "";
  const kindQ = filters.kind?.trim().toLowerCase() ?? "";
  const sourceQ = filters.source?.trim().toLowerCase() ?? "";
  const matched = file.signals
    .filter((s) => {
      if (topicQ && !s.topic.toLowerCase().includes(topicQ) && !s.summary.toLowerCase().includes(topicQ)) return false;
      if (kindQ && s.kind !== kindQ) return false;
      if (sourceQ && s.source.toLowerCase() !== sourceQ) return false;
      return true;
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const limit = Math.max(1, Math.min(200, Math.floor(filters.limit ?? 50)));
  return { signals: matched.slice(0, limit), total: matched.length, updatedAt: file.updatedAt };
}

export async function appendSignal(
  deps: SignalsStoreDeps,
  input: NewSignalInput,
): Promise<{ ok: true; signal: LearningSignal; total: number } | { ok: false; detail: string }> {
  const now = deps.now();
  const validated = validateSignalInput(input, now);
  if (!validated.ok) return validated;
  const file = parseSignalsFile(await deps.readData(SIGNALS_FILE));
  const nextSignals = [...file.signals, validated.signal];
  // Keep the most recent MAX_SIGNALS entries to stay safely below the 900 KB doc cap.
  const bounded = nextSignals.length > MAX_SIGNALS ? nextSignals.slice(nextSignals.length - MAX_SIGNALS) : nextSignals;
  const nextFile: SignalsFile = {
    version: 1,
    updatedAt: new Date(now).toISOString(),
    signals: bounded,
  };
  await deps.writeData(SIGNALS_FILE, JSON.stringify(nextFile));
  return { ok: true, signal: validated.signal, total: bounded.length };
}

export async function deleteSignal(deps: SignalsStoreDeps, id: string): Promise<boolean> {
  const file = parseSignalsFile(await deps.readData(SIGNALS_FILE));
  const next = file.signals.filter((s) => s.id !== id);
  if (next.length === file.signals.length) return false;
  const nextFile: SignalsFile = {
    version: 1,
    updatedAt: new Date(deps.now()).toISOString(),
    signals: next,
  };
  await deps.writeData(SIGNALS_FILE, JSON.stringify(nextFile));
  return true;
}

export function normalizeTopicKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function newSignalId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return `sig_${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
