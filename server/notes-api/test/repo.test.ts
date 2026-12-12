import { describe, expect, it } from "vitest";
import {
  ConflictError,
  InvalidPathError,
  NotFoundError,
  PayloadTooLargeError,
} from "../../../src/backend/cloud/errors";
import { encodeDataKey } from "../../../src/backend/cloud/paths";
import { MAX_PAYLOAD_BYTES } from "../../../src/backend/cloud/CloudRepository";
import { makeRepo } from "./helpers";

describe("NotesRepo over the Firestore REST fake", () => {
  it("writeNote creates a note plus its folder docs in one commit", async () => {
    const { repo, fake } = makeRepo();
    await repo.writeNote("Stats/Deep/Bayes.md", "prior");
    const noteDocs = [...fake.docs.keys()].filter((k) => k.startsWith("users/u1/notes/"));
    expect(noteDocs).toHaveLength(1);
    const fields = fake.docs.get(noteDocs[0])!.fields;
    expect(fields.path).toBe("Stats/Deep/Bayes.md");
    expect(fields.body).toBe("prior");
    expect(fields.size).toBe(5);
    for (const folder of ["Stats", "Stats/Deep"]) {
      expect(fake.docs.get(`users/u1/folders/${encodeDataKey(folder)}`)?.fields).toEqual({ path: folder });
    }
    const commit = fake.calls.find((c) => c.url.endsWith(":commit"))!.body as { writes: unknown[] };
    // Folder upserts + the note create, all in one atomic commit.
    expect(commit.writes).toHaveLength(3);
  });

  it("writeNote upserts an existing note in place (same doc id, no folders rewritten)", async () => {
    const { repo, fake } = makeRepo();
    await repo.writeNote("A.md", "one");
    const idBefore = [...fake.docs.keys()].find((k) => k.startsWith("users/u1/notes/"))!;
    await repo.writeNote("A.md", "two — ünïcode");
    const idsAfter = [...fake.docs.keys()].filter((k) => k.startsWith("users/u1/notes/"));
    expect(idsAfter).toEqual([idBefore]);
    const fields = fake.docs.get(idBefore)!.fields;
    expect(fields.body).toBe("two — ünïcode");
    expect(fields.size).toBe(new TextEncoder().encode("two — ünïcode").byteLength);
    // Second write is a PATCH, not another commit.
    expect(fake.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("writeNote with a bare name targets the .md path", async () => {
    const { repo } = makeRepo();
    const created = await repo.writeNote("Stats/Bayes", "body");
    expect(created.path).toBe("Stats/Bayes.md");
    expect(await repo.readNote("Stats/Bayes.md")).toBe("body");
    // …and reads fall back the same way.
    expect(await repo.readNote("Stats/Bayes")).toBe("body");
  });

  it("createNote writes a default body and conflicts on duplicates", async () => {
    const { repo } = makeRepo();
    await expect(repo.createNote("Stats/Bayes")).resolves.toBe("Stats/Bayes.md");
    expect(await repo.readNote("Stats/Bayes.md")).toBe("# Bayes\n\n");
    await expect(repo.createNote("Stats/Bayes")).rejects.toBeInstanceOf(ConflictError);
    await expect(repo.createNote("Stats/Bayes.md")).rejects.toBeInstanceOf(ConflictError);
  });

  it("rejects invalid and oversized writes", async () => {
    const { repo } = makeRepo();
    await expect(repo.writeNote("a/../b.md", "x")).rejects.toBeInstanceOf(InvalidPathError);
    await expect(repo.writeNote("", "x")).rejects.toBeInstanceOf(InvalidPathError);
    await expect(repo.writeNote("Huge.md", "x".repeat(MAX_PAYLOAD_BYTES + 1))).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  });

  it("listTree lists notes sorted with folders and their ancestors", async () => {
    const { repo } = makeRepo();
    await repo.writeNote("Stats/Deep/Prior.md", "p");
    await repo.writeNote("Zeta.md", "z");
    const tree = await repo.listTree();
    expect(tree.notes.map((n) => n.path)).toEqual(["Stats/Deep/Prior.md", "Zeta.md"]);
    expect(tree.folders).toEqual(["Stats", "Stats/Deep"]);
    expect(tree.notes[0].size).toBe(1);
    expect(typeof tree.notes[0].updatedAt).toBe("string");
    expect(tree.notes[0].id).toBeTruthy();
  });

  it("remove deletes a note, then 404s; folders delete recursively", async () => {
    const { repo } = makeRepo();
    await repo.writeNote("Trash/Deep/a.md", "a");
    await repo.writeNote("Trash/b.md", "b");
    await repo.writeNote("TrashCan/keep.md", "keep");
    await repo.remove("Trash/Deep/a.md");
    await expect(repo.remove("Trash/Deep/a.md")).rejects.toBeInstanceOf(NotFoundError);

    await repo.remove("Trash");
    const tree = await repo.listTree();
    expect(tree.notes.map((n) => n.path)).toEqual(["TrashCan/keep.md"]);
    expect(tree.folders).toEqual(["TrashCan"]);
    await expect(repo.remove("Trash")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("rename moves a note (keeping its doc id and body)", async () => {
    const { repo, fake } = makeRepo();
    await repo.writeNote("Old.md", "body");
    const idBefore = [...fake.docs.keys()].find((k) => k.startsWith("users/u1/notes/"))!;
    await expect(repo.rename("Old.md", "Sub/New")).resolves.toBe("Sub/New.md");
    const idsAfter = [...fake.docs.keys()].filter((k) => k.startsWith("users/u1/notes/"));
    expect(idsAfter).toEqual([idBefore]);
    expect(fake.docs.get(idBefore)!.fields).toMatchObject({ path: "Sub/New.md", body: "body" });
    expect(await repo.readNote("Old.md")).toBeNull();
  });

  it("rename conflicts, 404s, and refuses moving a folder into itself", async () => {
    const { repo } = makeRepo();
    await repo.writeNote("A.md", "a");
    await repo.writeNote("B.md", "b");
    await expect(repo.rename("A.md", "B.md")).rejects.toBeInstanceOf(ConflictError);
    await expect(repo.rename("Nope.md", "C.md")).rejects.toBeInstanceOf(NotFoundError);
    await repo.writeNote("X/inner.md", "x");
    await expect(repo.rename("X", "X/under")).rejects.toBeInstanceOf(InvalidPathError);
  });

  it("rename moves every child under a folder without touching prefix siblings", async () => {
    const { repo } = makeRepo();
    await repo.writeNote("Stats/Bayes.md", "bayes");
    await repo.writeNote("Stats/Deep/Prior.md", "prior");
    await repo.writeNote("Statistics/Other.md", "sibling");
    await repo.writeNote("Stats.md", "note named like the folder");

    await expect(repo.rename("Stats", "Math/Probability")).resolves.toBe("Math/Probability");
    const tree = await repo.listTree();
    expect(tree.notes.map((n) => n.path)).toEqual([
      "Math/Probability/Bayes.md",
      "Math/Probability/Deep/Prior.md",
      "Statistics/Other.md",
      "Stats.md",
    ]);
    expect(tree.folders.sort()).toEqual(["Math", "Math/Probability", "Math/Probability/Deep", "Statistics"]);
    expect(await repo.readNote("Math/Probability/Deep/Prior.md")).toBe("prior");
  });

  it("readData reassembles sealed append chunks behind the head", async () => {
    const { repo, fake } = makeRepo();
    const headId = encodeDataKey(".vault/srs-v2-manifest.json");
    fake.docs.set(`users/u1/data/${headId}`, {
      fields: { key: ".vault/srs-v2-manifest.json", text: "tail", parts: 2, updatedAt: "t" },
    });
    fake.docs.set(`users/u1/data/${headId}~0`, { fields: { key: ".vault/srs-v2-manifest.json", text: "one", part: 0, updatedAt: "t" } });
    fake.docs.set(`users/u1/data/${headId}~1`, { fields: { key: ".vault/srs-v2-manifest.json", text: "two", part: 1, updatedAt: "t" } });
    await expect(repo.readData(".vault/srs-v2-manifest.json")).resolves.toBe("onetwotail");
    await expect(repo.readData(".vault/never-written")).resolves.toBeNull();
  });

  it("scopes every operation to the caller's uid", async () => {
    const { repo } = makeRepo("u1");
    const other = makeRepo("u2");
    await repo.writeNote("Mine.md", "mine");
    const tree = await other.repo.listTree();
    expect(tree.notes).toEqual([]);
    expect(await other.repo.readNote("Mine.md")).toBeNull();
  });
});
