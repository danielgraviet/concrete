import { expect, it } from "vitest";
import { encodeDataKey } from "../../../src/backend/cloud/paths";
import { CARDS_MANIFEST_FILE } from "../../../src/learn/cardShards";
import { FirestoreClient } from "../src/firestore";
import { NotesRepo } from "../src/repo";
import { handleMcpRequest } from "../src/mcp";
import { FAKE_API_BASE, makeFakeFirestore, TEST_PROJECT } from "./helpers";

function fixture() {
  const fake = makeFakeFirestore();
  const repo = new NotesRepo(new FirestoreClient({
    projectId: TEST_PROJECT, apiBase: FAKE_API_BASE, fetchImpl: fake.fetch,
  }), "alice");
  const call = async (name: string, args = {}) => {
    const res = await handleMcpRequest(new Request("https://test/mcp", {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }), { uid: "alice", scopes: ["read"], repo, now: Date.now, cors: {} });
    return (await res.json<{ result: { structuredContent?: unknown; isError?: boolean; content: { text: string }[] } }>()).result;
  };
  return { ...fake, repo, call };
}

it("keeps a cold brief and due count within budget on a populated workspace", async () => {
  const { docs, calls, call, repo } = fixture();
  for (let i = 0; i < 231; i++) {
    docs.set(`users/alice/notes/${i}`, { fields: { path: `Folder${i % 51}/${i}.md`, body: `Question ${i}? :: Answer ${i}\n` } });
  }
  docs.set("users/bob/notes/b", { fields: { path: "Folder0/0.md", body: "foreign" } });
  await repo.writeData(CARDS_MANIFEST_FILE, JSON.stringify({ shards: 64 }));
  calls.length = 0;
  const brief = await call("get_learning_brief");
  expect(brief.structuredContent).toMatchObject({ cached: false, stats: { notes: 231, folders: 51, totalCards: 231 } });
  expect(calls.filter(c => c.url.endsWith(":batchGet")).length).toBeGreaterThanOrEqual(8);
  expect(calls.length).toBeLessThan(20);
  expect((await call("find_knowledge_gaps")).structuredContent).toMatchObject({ cached: true });
  expect((await call("read_note", { path: "Folder0/0.md" })).structuredContent).toMatchObject({ body: "Question 0? :: Answer 0\n" });
  calls.length = 0;
  expect((await call("get_vault_overview", { due: true, summary: true })).structuredContent).toMatchObject({ study: { dueNow: 0 } });
  expect(calls.length).toBeLessThan(10);
});

it("reassembles reversed batches of encoded keys, duplicates, missing records and sealed chunks", async () => {
  const { docs, repo } = fixture();
  const key = ".vault/a/b";
  const path = "users/alice/data/" + encodeDataKey(key);
  docs.set(path, { fields: { text: "C", parts: 2 } });
  docs.set(path + "~0", { fields: { text: "A" } });
  docs.set(path + "~1", { fields: { text: "B" } });
  expect(await Promise.all([key, "missing", key].map(k => repo.readData(k)))).toEqual(["ABC", null, "ABC"]);
});

it("returns computed results when optional caching fails and offers a fallback on budget errors", async () => {
  const { repo, call } = fixture();
  repo.writeData = async () => { throw Error("cache failed"); };
  expect((await call("get_learning_brief")).structuredContent).toHaveProperty("warning");
  repo.readAllNotes = async () => { throw Error("Too many subrequests by single Worker invocation"); };
  const result = await call("get_learning_brief");
  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("get_vault_overview");
});
