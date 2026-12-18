import { describe, expect, it } from "vitest";
import {
  decodeFields,
  decodeValue,
  encodeValue,
  FirestoreClient,
  FirestoreError,
  relDocId,
} from "../src/firestore";
import { FAKE_API_BASE, makeFakeFirestore, TEST_PROJECT } from "./helpers";

function client(fetchImpl: typeof fetch) {
  return new FirestoreClient({ projectId: TEST_PROJECT, apiBase: FAKE_API_BASE, fetchImpl });
}

describe("value mapping", () => {
  it("round-trips the types the repo stores", () => {
    const values = { path: "A/B.md", size: 42, ratio: 1.5, flag: true, none: null };
    const encoded = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, encodeValue(value)]),
    );
    expect(decodeFields(encoded as Record<string, Record<string, unknown>>)).toEqual(values);
  });

  it("encodes integers as REST string values", () => {
    expect(encodeValue(42)).toEqual({ integerValue: "42" });
    expect(encodeValue(1.5)).toEqual({ doubleValue: 1.5 });
    expect(decodeValue({ integerValue: "42" })).toBe(42);
  });
});

describe("FirestoreClient", () => {
  it("getDoc returns fields or null on 404", async () => {
    const fake = makeFakeFirestore();
    fake.docs.set("users/u1/notes/n1", { fields: { path: "A.md", body: "hi" } });
    const fs = client(fake.fetch);
    await expect(fs.getDoc("users/u1/notes/n1")).resolves.toEqual({ path: "A.md", body: "hi" });
    await expect(fs.getDoc("users/u1/notes/missing")).resolves.toBeNull();
  });

  it("listDocs paginates with nextPageToken and applies the field mask", async () => {
    const fake = makeFakeFirestore();
    for (let i = 0; i < 310; i += 1) {
      fake.docs.set(`users/u1/notes/n${String(i).padStart(3, "0")}`, {
        fields: { path: `Note ${i}.md`, body: `body-${i}` },
      });
    }
    const fs = client(fake.fetch);
    const docs = await fs.listDocs("users/u1/notes", { mask: ["path"] });
    expect(docs).toHaveLength(310);
    // Two GETs (300 + 10) and no body fields came back.
    const lists = fake.calls.filter((c) => c.method === "GET" && c.url.includes("?"));
    expect(lists).toHaveLength(2);
    expect(lists[0].url).toContain("mask.fieldPaths=path");
    expect(docs[0].fields).toEqual({ path: "Note 0.md" });
  });

  it("runQuery sends the EQUAL filter and returns matched docs", async () => {
    const fake = makeFakeFirestore();
    fake.docs.set("users/u1/notes/n1", { fields: { path: "A.md", body: "a" } });
    fake.docs.set("users/u1/notes/n2", { fields: { path: "B.md", body: "b" } });
    const fs = client(fake.fetch);

    const found = await fs.runQuery("users/u1", "notes", [{ field: "path", op: "EQUAL", value: "B.md" }], { limit: 1 });
    expect(found).toHaveLength(1);
    expect(found[0].fields).toEqual({ path: "B.md", body: "b" });

    const body = fake.calls[fake.calls.length - 1].body as Record<string, unknown>;
    expect(body).not.toHaveProperty("parent");
    expect(fake.calls.at(-1)?.url).toMatch(/\/documents\/users\/u1:runQuery$/);
    const structured = body.structuredQuery as Record<string, unknown>;
    expect(structured.from).toEqual([{ collectionId: "notes" }]);
    expect(structured.limit).toBe(1);
    const where = structured.where as { fieldFilter: Record<string, unknown> };
    expect(where.fieldFilter.op).toBe("EQUAL");
  });

  it("runQuery ANDs range filters for prefix scans", async () => {
    const fake = makeFakeFirestore();
    for (const [path, id] of [["Stats/A.md", "n1"], ["Stats/B.md", "n2"], ["Stats0/C.md", "n3"], ["Other/D.md", "n4"]] as const) {
      fake.docs.set(`users/u1/notes/${id}`, { fields: { path } });
    }
    const fs = client(fake.fetch);
    const found = await fs.runQuery("users/u1", "notes", [
      { field: "path", op: "GREATER_THAN_OR_EQUAL", value: "Stats/" },
      { field: "path", op: "LESS_THAN", value: "Stats0" },
    ]);
    expect(found.map((d) => d.fields.path).sort()).toEqual(["Stats/A.md", "Stats/B.md"]);
    const structured = (fake.calls[fake.calls.length - 1].body as Record<string, unknown>).structuredQuery as {
      where: { compositeFilter: { op: string; filters: unknown[] } };
    };
    expect(structured.where.compositeFilter.op).toBe("AND");
    expect(structured.where.compositeFilter.filters).toHaveLength(2);
  });

  it("patchDoc upserts and replaces all fields", async () => {
    const fake = makeFakeFirestore();
    const fs = client(fake.fetch);
    await fs.patchDoc("users/u1/notes/n1", { path: "A.md", body: "first", size: 5 });
    await fs.patchDoc("users/u1/notes/n1", { path: "A2.md", body: "second", size: 6, updatedAt: "2026-12-12T00:00:00Z" });
    expect(fake.docs.get("users/u1/notes/n1")?.fields).toEqual({
      path: "A2.md",
      body: "second",
      size: 6,
      updatedAt: "2026-12-12T00:00:00Z",
    });
  });

  it("commit honors exists:false preconditions atomically", async () => {
    const fake = makeFakeFirestore();
    const fs = client(fake.fetch);
    const write = fs.updateWrite("users/u1/notes/nnew", { path: "A.md", body: "x" }, { ifNotExists: true });
    await fs.commit([write]);
    expect(fake.docs.get("users/u1/notes/nnew")?.fields.path).toBe("A.md");

    // Same doc id again: the precondition fails and nothing in that commit applies.
    const loser = fs.updateWrite("users/u1/notes/nnew", { path: "A.md", body: "y" }, { ifNotExists: true });
    const unrelated = fs.updateWrite("users/u1/notes/nother", { path: "B.md", body: "z" });
    await expect(fs.commit([loser, unrelated])).rejects.toMatchObject({
      status: 409,
      code: "ALREADY_EXISTS",
    });
    expect(fake.docs.get("users/u1/notes/nnew")?.fields.body).toBe("x");
    expect(fake.docs.has("users/u1/notes/nother")).toBe(false);
  });

  it("commit update with mask merges only those fields", async () => {
    const fake = makeFakeFirestore();
    fake.docs.set("users/u1/notes/n1", { fields: { path: "A.md", body: "keep", size: 4 } });
    const fs = client(fake.fetch);
    await fs.commit([fs.updateWrite("users/u1/notes/n1", { path: "B.md", updatedAt: "t" }, { mask: ["path", "updatedAt"] })]);
    expect(fake.docs.get("users/u1/notes/n1")?.fields).toEqual({ path: "B.md", body: "keep", size: 4, updatedAt: "t" });
  });

  it("deleteDoc surfaces 404 as FirestoreError", async () => {
    const fake = makeFakeFirestore();
    const fs = client(fake.fetch);
    await expect(fs.deleteDoc("users/u1/notes/nope")).rejects.toBeInstanceOf(FirestoreError);
  });

  it("percent-encodes document ids containing % and dots", async () => {
    const fake = makeFakeFirestore();
    // The encoded data-key id for `.vault/srs.json`.
    const rawId = encodeURIComponent(".vault/srs.json").replace(/[._!~*'()]/g, (ch) =>
      `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    );
    fake.docs.set(`users/u1/data/${rawId}`, { fields: { key: ".vault/srs.json", text: "{}" } });
    const fs = client(fake.fetch);
    await expect(fs.getDoc(`users/u1/data/${rawId}`)).resolves.toEqual({ key: ".vault/srs.json", text: "{}" });
    // The URL double-encodes the raw % signs.
    const lastUrl = fake.calls[fake.calls.length - 1].url;
    expect(lastUrl).toContain(encodeURIComponent(rawId));
    expect(relDocId(`projects/p/databases/(default)/documents/users/u1/data/${rawId}`)).toBe(rawId);
  });
});
