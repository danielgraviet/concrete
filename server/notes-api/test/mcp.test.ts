import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/app";
import { AuthError } from "../src/auth";
import type { Scope } from "../src/scopes";
import { FakeVaultRepo, makeConfig } from "./helpers";

function makeMcpHarness() {
  const repo = new FakeVaultRepo();
  const tokenScopes = new Map<string, { uid: string; scopes: Scope[] }>([
    ["full", { uid: "alice", scopes: ["read", "write", "signals"] }],
    ["readonly", { uid: "alice", scopes: ["read"] }],
  ]);
  const deps = {
    config: makeConfig({ publicUrl: "https://api.concrete.test" }),
    verifyToken: async (token: string) => {
      const entry = tokenScopes.get(token);
      if (!entry) throw new AuthError("bad token");
      return { uid: entry.uid, scopes: entry.scopes };
    },
    openRepo: () => repo as never,
  };
  const mcp = (body: unknown, token = "full") =>
    handleRequest(
      new Request("https://api.concrete.test/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      deps,
    );
  return { deps, repo, mcp };
}

describe("Remote MCP server (/mcp)", () => {
  it("enforces Bearer auth with WWW-Authenticate discovery header and rejects GET", async () => {
    const { deps } = makeMcpHarness();
    const unauth = await handleRequest(new Request("https://api.concrete.test/mcp", { method: "POST", body: "{}" }), deps);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://api.concrete.test/.well-known/oauth-protected-resource"',
    );

    const getRes = await handleRequest(
      new Request("https://api.concrete.test/mcp", {
        method: "GET",
        headers: { authorization: "Bearer full" },
      }),
      deps,
    );
    expect(getRes.status).toBe(405);

    const delRes = await handleRequest(
      new Request("https://api.concrete.test/mcp", {
        method: "DELETE",
        headers: { authorization: "Bearer full" },
      }),
      deps,
    );
    expect(delRes.status).toBe(204);
  });

  it("handles initialize, notification, tools/list, tools/call, resources, and scope checks", async () => {
    const { repo, mcp } = makeMcpHarness();
    await repo.createNote("Stats/Bayes.md", "# Bayes\n\nSee [[Priors]].\n");

    const init = await mcp({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(init.status).toBe(200);
    const initJson = (await init.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(initJson.result.protocolVersion).toBe("2025-06-18");
    expect(initJson.result.serverInfo.name).toBe("concrete-notes-mcp");

    const notif = await mcp({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notif.status).toBe(202);

    const toolsRes = await mcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolsJson = (await toolsRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(toolsJson.result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "get_learning_brief",
        "find_knowledge_gaps",
        "log_learning_signal",
        "search_notes",
        "write_note",
        "rename_note",
        "delete_note",
      ]),
    );

    // Log a signal via MCP
    const logRes = await mcp({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "log_learning_signal",
        arguments: { topic: "Epistemic Uncertainty", kind: "gap", summary: "Confused with aleatoric noise", source: "chatgpt" },
      },
    });
    expect(((await logRes.json()) as { result: { isError?: boolean } }).result.isError).toBeUndefined();

    // Read brief reflects both the broken wikilink and the logged signal
    const briefRes = await mcp({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_learning_brief", arguments: { format: "markdown" } },
    });
    const briefText = ((await briefRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text;
    expect(briefText).toContain("Priors");
    expect(briefText).toContain("Epistemic Uncertainty");

    // Read-only token is blocked from write_note and log_learning_signal
    const blockedWrite = await mcp(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "write_note", arguments: { path: "X.md", body: "# X" } } },
      "readonly",
    );
    expect(((await blockedWrite.json()) as { result: { isError?: boolean } }).result.isError).toBe(true);
    const blockedSignal = await mcp(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "log_learning_signal", arguments: { topic: "X", summary: "Y" } } },
      "readonly",
    );
    expect(((await blockedSignal.json()) as { result: { isError?: boolean } }).result.isError).toBe(true);

    // Write + read + rename + delete note round-trip via MCP
    await mcp({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "write_note", arguments: { path: "Systems/MVCC.md", body: "# MVCC\n\nSnapshots.\n" } } });
    const readRes = await mcp({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "read_note", arguments: { path: "Systems/MVCC" } } });
    expect(((await readRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0].text).toBe("# MVCC\n\nSnapshots.\n");

    const renameRes = await mcp({ jsonrpc: "2.0", id: 81, method: "tools/call", params: { name: "rename_note", arguments: { from: "Systems/MVCC.md", to: "Databases/MVCC" } } });
    const renameJson = (await renameRes.json()) as { result: { isError?: boolean; structuredContent: { from: string; path: string } } };
    expect(renameJson.result.isError).toBeUndefined();
    expect(renameJson.result.structuredContent).toEqual({ from: "Systems/MVCC.md", path: "Databases/MVCC.md" });

    const missingRename = await mcp({ jsonrpc: "2.0", id: 82, method: "tools/call", params: { name: "rename_note", arguments: { from: "Missing.md", to: "Other.md" } } });
    expect(((await missingRename.json()) as { result: { isError?: boolean } }).result.isError).toBe(true);

    const conflictRename = await mcp({ jsonrpc: "2.0", id: 83, method: "tools/call", params: { name: "rename_note", arguments: { from: "Databases/MVCC.md", to: "Stats/Bayes.md" } } });
    expect(((await conflictRename.json()) as { result: { isError?: boolean } }).result.isError).toBe(true);

    const blockedRename = await mcp(
      { jsonrpc: "2.0", id: 84, method: "tools/call", params: { name: "rename_note", arguments: { from: "Databases/MVCC.md", to: "X.md" } } },
      "readonly",
    );
    expect(((await blockedRename.json()) as { result: { isError?: boolean } }).result.isError).toBe(true);

    const blockedDelete = await mcp(
      { jsonrpc: "2.0", id: 85, method: "tools/call", params: { name: "delete_note", arguments: { path: "Databases/MVCC.md" } } },
      "readonly",
    );
    expect(((await blockedDelete.json()) as { result: { isError?: boolean } }).result.isError).toBe(true);

    const deleteRes = await mcp({ jsonrpc: "2.0", id: 86, method: "tools/call", params: { name: "delete_note", arguments: { path: "Databases/MVCC.md" } } });
    const deleteJson = (await deleteRes.json()) as { result: { isError?: boolean; structuredContent: { deleted: boolean; path: string } } };
    expect(deleteJson.result.isError).toBeUndefined();
    expect(deleteJson.result.structuredContent).toEqual({ deleted: true, path: "Databases/MVCC.md" });

    const missingDelete = await mcp({ jsonrpc: "2.0", id: 87, method: "tools/call", params: { name: "delete_note", arguments: { path: "Databases/MVCC.md" } } });
    expect(((await missingDelete.json()) as { result: { isError?: boolean } }).result.isError).toBe(true);

    // Resources list + read
    const resList = await mcp({ jsonrpc: "2.0", id: 9, method: "resources/list" });
    expect(((await resList.json()) as { result: { resources: Array<{ uri: string }> } }).result.resources.map((r) => r.uri)).toEqual([
      "concrete://brief",
      "concrete://gaps",
      "concrete://signals",
    ]);
    const resRead = await mcp({ jsonrpc: "2.0", id: 10, method: "resources/read", params: { uri: "concrete://gaps" } });
    expect(((await resRead.json()) as { result: { contents: Array<{ text: string }> } }).result.contents[0].text).toContain("Priors");

    // Batch request
    const batch = await mcp([
      { jsonrpc: "2.0", id: 11, method: "ping" },
      { jsonrpc: "2.0", id: 12, method: "no_such_method" },
    ]);
    const batchJson = (await batch.json()) as Array<{ id: number; result?: unknown; error?: { code: number } }>;
    expect(batchJson).toHaveLength(2);
    expect(batchJson[0].result).toEqual({});
    expect(batchJson[1].error?.code).toBe(-32601);
  });
});

describe("agent discovery and recovery", () => {
  it("limits discovery to the caller and rejects an invalid category before scanning", async () => {
    const { mcp } = makeMcpHarness();
    const res = await mcp([
      { jsonrpc: "2.0", id: 1, method: "initialize" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "find_knowledge_gaps", arguments: { category: "frontiers" } } },
    ], "readonly");
    const [init, list, gaps] = await res.json<Array<{ result: { instructions: string; tools: { name: string }[]; isError: boolean; content: { text: string }[] } }>>();
    expect(init.result.instructions).not.toContain("log_learning_signal");
    expect(list.result.tools.map(t => t.name)).toContain("read_note");
    expect(list.result.tools.map(t => t.name)).not.toContain("write_note");
    expect(list.result.tools.map(t => t.name)).not.toContain("rename_note");
    expect(list.result.tools.map(t => t.name)).not.toContain("delete_note");
    expect(list.result.tools.map(t => t.name)).not.toContain("log_learning_signal");
    expect(gaps.result.isError).toBe(true);
    expect(gaps.result.content[0].text).toContain("revisit, bridge, verify, frontier");
  });

  it("supports a compact fallback, pagination and path plus body search", async () => {
    const { repo, mcp } = makeMcpHarness();
    await repo.createNote("Database/MVCC.md", "Database\nSnapshot isolation");
    await repo.createNote("Database/WAL.md", "Log");
    const call = async (name: string, args: object) => {
      const response = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return (await response.json<{ result: { structuredContent: unknown } }>()).result.structuredContent;
    };
    expect(await call("get_vault_overview", { summary: true })).not.toHaveProperty("notes");
    expect(await call("get_vault_overview", { limit: 1 })).toMatchObject({ nextOffset: 1 });
    expect(await call("get_vault_overview", { limit: 1, offset: 1 })).toMatchObject({ nextOffset: null, notes: [{ path: "Database/WAL.md" }] });
    expect(await call("search_notes", { query: "database isolation" })).toMatchObject({ hits: [{ line: 1, snippet: "Snapshot isolation" }] });
  });
});
