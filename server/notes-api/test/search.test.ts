import { describe, expect, it } from "vitest";
import { searchNotes } from "../src/search";

const NOTES = [
  {
    path: "Stats/Bayes.md",
    body: "---\ntitle: Bayes\ntype: note\n---\n\n# Bayes rule\n\nWhat does the posterior depend on? :: Prior and likelihood.\n",
  },
  { path: "Ideas.md", body: "Back to [[Bayes]].\n" },
  {
    path: "Buried.md",
    body:
      "Some long line where the keyword posterior is mentioned deep in a paragraph that goes on and on and on and continues so that the snippet is windowed around the match for a useful one-line preview of the hit and then keeps going for a while longer so the window ends before the text does.\n",
  },
];

describe("searchNotes", () => {
  it("requires every term to match (AND) across path or body, case-insensitive", () => {
    const hits = searchNotes(NOTES, "bayes posterior");
    expect(hits.map((h) => h.path)).toEqual(["Stats/Bayes.md"]);
    expect(searchNotes(NOTES, "bayes missingterm")).toEqual([]);
  });

  it("ranks all-terms-in-path hits above body-only hits", () => {
    const hits = searchNotes(NOTES, "bayes");
    expect(hits.map((h) => h.path)).toEqual(["Stats/Bayes.md", "Ideas.md"]);
    expect(hits[0].line).toBeNull();
  });

  it("reports the first matching raw line, with a snippet", () => {
    // Raw lines: 0 '---', 1 'title: Bayes', 2 'type: note', 3 '---', 4 '', 5 '# Bayes rule', …
    const hits = searchNotes(NOTES, "posterior depend");
    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit.path).toBe("Stats/Bayes.md");
    expect(hit.line).toBe(7);
    expect(hit.snippet).toContain("What does the posterior depend on?");
  });

  it("windows long snippet lines around the first match", () => {
    const hits = searchNotes(NOTES, "windowed preview").filter((h) => h.path === "Buried.md");
    expect(hits).toHaveLength(1);
    expect(hits[0].snippet.startsWith("…")).toBe(true);
    expect(hits[0].snippet.endsWith("…")).toBe(true);
    expect(hits[0].snippet).toContain("windowed");
  });

  it("respects the limit and ignores empty queries", () => {
    expect(searchNotes(NOTES, "e", 2)).toHaveLength(2);
    expect(searchNotes(NOTES, "")).toEqual([]);
    expect(searchNotes(NOTES, "   ")).toEqual([]);
  });
});
