import { describe, expect, it } from "vitest";
import { appendSignal, deleteSignal, listSignals, MAX_SIGNALS, SIGNALS_FILE } from "../src/signals";
import { FakeVaultRepo } from "./helpers";

describe("learning signals store", () => {
  it("appends, filters, validates, and deletes signals", async () => {
    const repo = new FakeVaultRepo();
    let now = Date.parse("2026-12-18T12:00:00.000Z");
    const deps = {
      readData: (k: string) => repo.readData(k),
      writeData: (k: string, t: string) => repo.writeData(k, t),
      now: () => now,
    };

    const bad = await appendSignal(deps, { topic: "", summary: "missing topic" });
    expect(bad.ok).toBe(false);

    const badKind = await appendSignal(deps, { topic: "MVCC", kind: "invalid", summary: "x" });
    expect(badKind.ok).toBe(false);

    const s1 = await appendSignal(deps, {
      topic: "Postgres MVCC",
      kind: "confusion",
      summary: "Mixed up snapshot isolation with read committed.",
      source: "codex",
      severity: 3,
    });
    expect(s1.ok).toBe(true);
    now += 1000;
    const s2 = await appendSignal(deps, {
      topic: "Bayes",
      kind: "question",
      summary: "When are conjugate priors worth using?",
      source: "chatgpt",
    });
    expect(s2.ok).toBe(true);

    const all = await listSignals(deps);
    expect(all.total).toBe(2);
    expect(all.signals[0].topic).toBe("Bayes"); // newest first

    const filtered = await listSignals(deps, { source: "codex" });
    expect(filtered.total).toBe(1);
    expect(filtered.signals[0].topic).toBe("Postgres MVCC");

    if (s1.ok) {
      expect(await deleteSignal(deps, s1.signal.id)).toBe(true);
      expect(await deleteSignal(deps, s1.signal.id)).toBe(false);
    }
    expect((await listSignals(deps)).total).toBe(1);
  });

  it("recovers from malformed JSON and caps stored signals", async () => {
    const repo = new FakeVaultRepo();
    await repo.writeData(SIGNALS_FILE, "{corrupted");
    const deps = {
      readData: (k: string) => repo.readData(k),
      writeData: (k: string, t: string) => repo.writeData(k, t),
      now: () => Date.parse("2026-12-18T12:00:00.000Z"),
    };
    expect((await listSignals(deps)).total).toBe(0);

    const seeded = Array.from({ length: MAX_SIGNALS }, (_, i) => ({
      id: `sig_${i}`,
      topic: `T${i}`,
      kind: "gap",
      summary: "s",
      source: "test",
      notePath: null,
      severity: 2,
      createdAt: "2026-12-01T00:00:00.000Z",
    }));
    await repo.writeData(SIGNALS_FILE, JSON.stringify({ version: 1, updatedAt: "", signals: seeded }));
    const appended = await appendSignal(deps, { topic: "Latest", summary: "newest" });
    expect(appended.ok).toBe(true);
    if (appended.ok) expect(appended.total).toBe(MAX_SIGNALS);
  });
});
