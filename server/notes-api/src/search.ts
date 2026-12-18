/**
 * Plain substring search across note paths and bodies. Simpler than the app's
 * weighted token index (title/heading/body scoring, phrase matching) — this is
 * the "good enough for an agent" version: every term must appear somewhere in
 * the path or body, case-insensitive, with a one-line snippet at the first hit.
 *
 * Line numbers are 0-based and refer to the raw stored markdown (frontmatter
 * included), matching what `GET /v1/notes/{path}` returns.
 */

export interface SearchHit {
  path: string;
  title: string;
  /** 0-based line of the first matching line, or null when only the path matched. */
  line: number | null;
  snippet: string;
}

export function searchNotes(
  notes: Array<{ path: string; body: string }>,
  query: string,
  limit = 20,
): SearchHit[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const hits: Array<{ hit: SearchHit; allInPath: boolean }> = [];
  for (const note of notes) {
    const pathLower = note.path.toLowerCase();
    if (terms.every((term) => pathLower.includes(term))) {
      hits.push({
        hit: { path: note.path, title: titleOf(note.path), line: null, snippet: "" },
        allInPath: true,
      });
      continue;
    }
    const lines = note.body.replace(/\r\n?/g, "\n").split("\n");
    const bodyLower = note.body.toLowerCase();
    const bodyTerms = terms.filter(term => !pathLower.includes(term));
    if (!bodyTerms.every(term => bodyLower.includes(term))) continue;
    const hitLine = lines.findIndex((line) => bodyTerms.some((term) => line.toLowerCase().includes(term)));
    hits.push({
      hit: {
        path: note.path,
        title: titleOf(note.path),
        line: hitLine >= 0 ? hitLine : null,
        snippet: hitLine >= 0 ? snippetOf(lines[hitLine] ?? "", bodyTerms) : "",
      },
      allInPath: false,
    });
  }
  hits.sort(
    (a, b) =>
      Number(b.allInPath) - Number(a.allInPath) ||
      a.hit.path.localeCompare(b.hit.path),
  );
  return hits.slice(0, Math.max(1, Math.min(limit, 50))).map((entry) => entry.hit);
}

function titleOf(path: string): string {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.md$/i, "");
}

const SNIPPET_LENGTH = 140;
const SNIPPET_LEAD = 40;

/** One-line preview windowed around the first matching term. */
function snippetOf(line: string, terms: string[]): string {
  const text = line
    .replace(/^\s*(#{1,6}|>|[-*+]|\d+[.)])\s+/, "")
    .replace(/^\[[ xX]\]\s+/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= SNIPPET_LENGTH) return text;
  const lower = text.toLowerCase();
  const first = Math.min(
    ...terms.map((term) => {
      const at = lower.indexOf(term);
      return at >= 0 ? at : Number.MAX_SAFE_INTEGER;
    }),
  );
  const start = first === Number.MAX_SAFE_INTEGER ? 0 : Math.max(0, first - SNIPPET_LEAD);
  const end = Math.min(text.length, start + SNIPPET_LENGTH);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}
