import { describe, expect, it } from "vitest";
import { handleRequest, MAX_BODY_BYTES, type Deps } from "../src/app";
import { BurstLimiter } from "../src/burst";
import { MANIFEST_FILE, shardFile } from "../src/study";
import { studyDay } from "../../../src/learn/studyDay";
import {
  apiRequest,
  FakeVaultRepo,
  makeConfig,
  makeRouteDeps,
} from "./helpers";

describe("handleRequest routing", () => {
  it("serves /health without auth (and subsystem details with ?details=true)", async () => {
    const { deps } = makeRouteDeps();
    const res = await handleRequest(apiRequest("GET", "/health", { token: null }), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, vault: true });

    const detailed = await handleRequest(apiRequest("GET", "/health?details=true", { token: null }), deps);
    expect(detailed.status).toBe(200);
    expect(await detailed.json()).toMatchObject({
      ok: true,
      vault: true,
      service: "concrete-notes-api",
      subsystems: { firestore: true, mcp: true, openapi: true },
    });
  });

  it("answers 405 for non-GET /health and 404 for unknown routes", async () => {
    const { deps } = makeRouteDeps();
    expect((await handleRequest(apiRequest("POST", "/health"), deps)).status).toBe(405);
    expect((await handleRequest(apiRequest("GET", "/v1/other"), deps)).status).toBe(404);
    expect((await handleRequest(apiRequest("GET", "/"), deps)).status).toBe(404);
  });

  it("requires a valid bearer token on /v1 routes", async () => {
    const { deps } = makeRouteDeps();
    expect((await handleRequest(apiRequest("GET", "/v1/notes", { token: null }), deps)).status).toBe(401);
    expect((await handleRequest(apiRequest("GET", "/v1/notes", { token: "bad:alice" }), deps)).status).toBe(401);
    const res = await handleRequest(apiRequest("GET", "/v1/notes", { token: "bad:alice" }), deps);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("answers 503 vault_unavailable when no service account is configured", async () => {
    const { deps } = makeRouteDeps({ config: makeConfig({ serviceAccount: null }) });
    const res = await handleRequest(apiRequest("GET", "/v1/notes"), deps);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "vault_unavailable" });
    const health = await handleRequest(apiRequest("GET", "/health", { token: null }), deps);
    expect(((await health.json()) as { vault: boolean }).vault).toBe(false);
  });

  it("handles CORS preflight for allowed origins and echoes CORS headers", async () => {
    const { deps } = makeRouteDeps();
    const preflightOk = await handleRequest(
      apiRequest("OPTIONS", "/v1/notes", { token: null, origin: "https://app.example.com" }),
      deps,
    );
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(preflightOk.headers.get("access-control-allow-methods")).toContain("PUT");

    const preflightBad = await handleRequest(
      apiRequest("OPTIONS", "/v1/notes", { token: null, origin: "https://evil.example.com" }),
      deps,
    );
    expect(preflightBad.status).toBe(403);

    const res = await handleRequest(
      apiRequest("GET", "/v1/notes", { origin: "http://localhost:5173" }),
      deps,
    );
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(res.headers.get("vary")).toBe("Origin");
  });

  it("lists, creates, reads, updates and deletes notes", async () => {
    const repo = new FakeVaultRepo();
    const { deps } = makeRouteDeps({ repo });

    expect(await (await handleRequest(apiRequest("GET", "/v1/notes"), deps)).json()).toEqual({
      notes: [],
      folders: [],
    });

    const created = await handleRequest(
      apiRequest("POST", "/v1/notes", { body: { name: "Stats/Bayes" } }),
      deps,
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ path: "Stats/Bayes.md" });

    const duplicate = await handleRequest(
      apiRequest("POST", "/v1/notes", { body: { name: "Stats/Bayes" } }),
      deps,
    );
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: "conflict" });

    const tree = (await (await handleRequest(apiRequest("GET", "/v1/notes"), deps)).json()) as {
      notes: Array<{ path: string }>;
      folders: string[];
    };
    expect(tree.notes.map((n) => n.path)).toEqual(["Stats/Bayes.md"]);
    expect(tree.folders).toEqual(["Stats"]);

    const read = await handleRequest(apiRequest("GET", "/v1/notes/Stats/Bayes.md"), deps);
    expect(await read.json()).toMatchObject({ path: "Stats/Bayes.md", body: "# Bayes\n\n" });

    const raw = await handleRequest(apiRequest("GET", "/v1/notes/Stats/Bayes.md?raw=true"), deps);
    expect(await raw.text()).toBe("# Bayes\n\n");
    expect(raw.headers.get("content-type")).toContain("text/markdown");

    const updated = await handleRequest(
      apiRequest("PUT", "/v1/notes/Stats/Bayes", { body: { body: "# Bayes\n\nPosterior ∝ likelihood.\n" } }),
      deps,
    );
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ path: "Stats/Bayes.md" });

    expect((await handleRequest(apiRequest("DELETE", "/v1/notes/Stats/Bayes.md"), deps)).status).toBe(200);
    expect((await handleRequest(apiRequest("GET", "/v1/notes/Stats/Bayes.md"), deps)).status).toBe(404);
    expect((await handleRequest(apiRequest("DELETE", "/v1/notes/Stats/Bayes.md"), deps)).status).toBe(404);
  });

  it("validates bodies on note writes", async () => {
    const repo = new FakeVaultRepo();
    const { deps } = makeRouteDeps({ repo });
    const missing = await handleRequest(apiRequest("PUT", "/v1/notes/A.md", { body: {} }), deps);
    expect(missing.status).toBe(400);
    const notJson = await handleRequest(apiRequest("PUT", "/v1/notes/A.md", { body: "nope{" }), deps);
    expect(notJson.status).toBe(400);
    const badName = await handleRequest(apiRequest("POST", "/v1/notes", { body: { name: "" } }), deps);
    expect(badName.status).toBe(400);
  });

  it("rejects oversized request bodies with 413", async () => {
    const { deps } = makeRouteDeps();
    const big = new Request("https://notes-api.example.com/v1/notes/A.md", {
      method: "PUT",
      headers: { authorization: "Bearer good:alice", "content-length": String(MAX_BODY_BYTES + 1) },
    });
    const res = await handleRequest(big, deps);
    expect(res.status).toBe(413);
  });

  it("renames notes through /v1/rename", async () => {
    const repo = new FakeVaultRepo();
    await repo.createNote("Old.md", "body");
    const { deps } = makeRouteDeps({ repo });
    const res = await handleRequest(apiRequest("POST", "/v1/rename", { body: { from: "Old.md", to: "Sub/New" } }), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: "Sub/New.md" });
    expect((await handleRequest(apiRequest("GET", "/v1/notes/Old.md"), deps)).status).toBe(404);
    const missing = await handleRequest(apiRequest("POST", "/v1/rename", { body: { from: "Ghost.md", to: "X.md" } }), deps);
    expect(missing.status).toBe(404);
    const invalid = await handleRequest(apiRequest("POST", "/v1/rename", { body: { from: "Old" } }), deps);
    expect(invalid.status).toBe(400);
  });

  it("searches across notes", async () => {
    const repo = new FakeVaultRepo();
    await repo.createNote("Stats/Bayes.md", "# Bayes\n\nPosterior ∝ likelihood.\n");
    await repo.createNote("Ideas.md", "Just thoughts.\n");
    const { deps } = makeRouteDeps({ repo });
    const res = await handleRequest(apiRequest("GET", "/v1/search?q=posterior"), deps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { query: string; hits: Array<{ path: string }> };
    expect(body.query).toBe("posterior");
    expect(body.hits.map((h) => h.path)).toEqual(["Stats/Bayes.md"]);
    expect((await handleRequest(apiRequest("GET", "/v1/search"), deps)).status).toBe(400);
  });

  it("serves note context", async () => {
    const repo = new FakeVaultRepo();
    await repo.createNote("Welcome.md", "# Hi\n\nSee [[Other]].\n\nQ :: A.\n");
    await repo.createNote("Other.md", "Back to [[Welcome]].\n");
    const { deps } = makeRouteDeps({ repo });
    const res = await handleRequest(apiRequest("GET", "/v1/notes/Welcome.md/context"), deps);
    expect(res.status).toBe(200);
    const context = (await res.json()) as {
      title: string;
      backlinks: Array<{ path: string }>;
      cards: { cardCount: number };
    };
    expect(context.title).toBe("Welcome");
    expect(context.backlinks.map((b) => b.path)).toEqual(["Other.md"]);
    expect(context.cards.cardCount).toBe(1);
    // Trailing slashes work on both the route and the note path.
    const slashed = await handleRequest(apiRequest("GET", "/v1/notes/Welcome.md/context/"), deps);
    expect(slashed.status).toBe(200);
    const slashedPath = await handleRequest(apiRequest("GET", "/v1/notes/Welcome.md/"), deps);
    expect(slashedPath.status).toBe(200);
    // A note literally named `context` is still readable.
    await repo.createNote("context", "edge case\n");
    const named = await handleRequest(apiRequest("GET", "/v1/notes/context"), deps);
    expect(named.status).toBe(200);
    expect((await handleRequest(apiRequest("GET", "/v1/notes/Missing.md/context"), deps)).status).toBe(404);
    expect((await handleRequest(apiRequest("POST", "/v1/notes/Welcome.md/context"), deps)).status).toBe(405);
  });

  it("summarizes the vault, optionally with due counts", async () => {
    const repo = new FakeVaultRepo();
    await repo.createNote("A.md", "x");
    const today = studyDay(Date.now());
    repo.dataFiles.set(MANIFEST_FILE, {
      head: JSON.stringify({ version: 2, shards: 2, days: { [today]: { reviews: 5 } }, quizzes: {} }),
      parts: [],
    });
    repo.dataFiles.set(shardFile(0), {
      head: JSON.stringify({
        cards: { c1: { path: "A.md", kind: "basic", fp: "b|x", sched: { due: 1, stability: 1, difficulty: 5, elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 1, lapses: 0, state: 2 } } },
      }),
      parts: [],
    });
    repo.dataFiles.set(shardFile(1), { head: JSON.stringify({ cards: {} }), parts: [] });
    const { deps } = makeRouteDeps({ repo });

    const plain = (await (await handleRequest(apiRequest("GET", "/v1/vault"), deps)).json()) as {
      counts: { notes: number; folders: number };
      study: Record<string, unknown>;
    };
    expect(plain.counts).toEqual({ notes: 1, folders: 0 });
    expect(plain.study.streakDays).toBe(1);
    expect(plain.study.totalReviews).toBe(5);
    expect("dueNow" in plain.study).toBe(false);

    const withDue = (await (await handleRequest(apiRequest("GET", "/v1/vault?due=true"), deps)).json()) as {
      study: { dueNow: number; shards: number };
    };
    expect(withDue.study.dueNow).toBe(1);
    expect(withDue.study.shards).toBe(2);
  });

  it("rejects malformed percent-encoding in note paths", async () => {
    const { deps } = makeRouteDeps();
    const res = await handleRequest(apiRequest("GET", "/v1/notes/%E0%A4%A"), deps);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "bad_request" });
  });

  it("rate-limits a burst of requests per uid", async () => {
    const repo = new FakeVaultRepo();
    const deps: Deps = {
      config: makeConfig(),
      verifyToken: async (token) => (token.startsWith("good:") ? { uid: token.slice(5) } : { uid: "anon" }),
      openRepo: () => repo as never,
      burst: new BurstLimiter(3, 2, 60_000),
    };
    expect((await handleRequest(apiRequest("GET", "/v1/notes"), deps)).status).toBe(200);
    expect((await handleRequest(apiRequest("GET", "/v1/notes"), deps)).status).toBe(200);
    expect((await handleRequest(apiRequest("GET", "/v1/notes"), deps)).status).toBe(429);
    // Another uid is unaffected.
    expect((await handleRequest(apiRequest("GET", "/v1/notes", { token: "good:bob" }), deps)).status).toBe(200);
  });
});
