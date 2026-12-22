/**
 * Remote MCP Server over Streamable HTTP (JSON-RPC 2.0) at `POST /mcp`.
 *
 * Works directly with ChatGPT remote MCP connectors, Claude, Codex, Cursor,
 * and any MCP-compliant agent harness using the exact same Bearer auth
 * (OAuth 2.1 access token, PAT, or Firebase ID token) and scopes as `/v1/*`.
 */

import { CloudError } from "../../../src/backend/cloud/errors";
import { FirestoreError } from "./firestore";
import { hasScope, type Scope } from "./scopes";
import type { NotesRepo } from "./repo";
import { searchNotes } from "./search";
import { buildNoteContext } from "./context";
import { countDue, MANIFEST_FILE, parseManifest, shardCount, shardFile, summarizeStudy } from "./study";
import { findKnowledgeGaps, getLearningBrief, renderBriefMarkdown, type GapCategory } from "./learning";
import { appendSignal, listSignals, SIGNAL_KINDS } from "./signals";
import type { Cors } from "./http";
import type { PostHogMCP } from "@posthog/mcp";

/** PostHog MCP analytics client; optional so the server runs unchanged without one. */
export type McpAnalyticsClient = PostHogMCP;

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "concrete-notes-mcp", version: "0.3.0" };

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpCaller {
  uid: string;
  scopes?: readonly Scope[];
  repo: NotesRepo;
  cors: Cors;
  now: () => number;
  analytics?: McpAnalyticsClient | null;
}

/** Per-request transport details used only for analytics. */
interface RequestMeta {
  sessionId?: string;
  protocolVersion?: string;
}

interface ToolDef {
  name: string;
  description: string;
  requiredScope: Scope;
  inputSchema: Record<string, unknown>;
}

const TOOLS: ToolDef[] = [
  {
    name: "get_learning_brief",
    description:
      "Get a compact learning brief summarizing mastery, fragile/due cards, broken wikilinks, uncarded notes, strong areas, and cross-agent signals. Call this first before tutoring or recommending what to study next.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean", description: "Bypass cache and rescan the vault." },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "Max items per category (default 5)." },
        format: { type: "string", enum: ["json", "markdown"], description: "Output format (default markdown)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "find_knowledge_gaps",
    description: "List ranked knowledge gaps across notes, flashcards (including linked cards), wikilinks, quizzes, and cross-agent signals.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Revisit due or fragile material, bridge unresolved links or signals, verify untested notes, or explore frontier candidates such as isolated notes. These are clues, not mastery assessments.", enum: ["revisit", "bridge", "verify", "frontier"] },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max gaps to return (default 20)." },
        refresh: { type: "boolean", description: "Bypass cache and rescan the vault." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "log_learning_signal",
    description:
      "Record a learning signal (confusion, question, gap, mastered, work_context, study_note) discovered during a chat, coding session, or PR review so future briefs adapt across all agents.",
    requiredScope: "signals",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "Concept or topic name (e.g. 'Postgres MVCC')." },
        kind: { type: "string", enum: [...SIGNAL_KINDS], description: "Signal type (default 'gap')." },
        summary: { type: "string", description: "Short evidence summary of what happened or what to learn." },
        source: { type: "string", description: "Caller identifier (e.g. 'chatgpt', 'claude', 'codex', 'devin')." },
        notePath: { type: "string", description: "Optional related Concrete note path." },
        severity: { type: "integer", minimum: 1, maximum: 3, description: "1=low, 2=medium, 3=high (default 2)." },
      },
      required: ["topic", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "list_learning_signals",
    description: "List recently logged cross-agent learning signals, optionally filtered by topic, kind, or source.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string" },
        kind: { type: "string", enum: [...SIGNAL_KINDS] },
        source: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_vault_overview",
    description: "Get counts and study stats. Use summary=true for counts only, or page through paths with nextOffset.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "boolean", description: "Omit note and folder listings." },
        prefix: { type: "string", description: "Match the start of a vault-relative path, e.g. Systems/." },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Page size per list (default 30)." },
        due: { type: "boolean", description: "Include total due cards count (reads SRS shards)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_notes",
    description: "Search notes by keyword across paths and markdown bodies.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Space-separated search terms (all must match)." },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "read_note",
    description: "Read the raw markdown body of a Concrete note.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative note path (e.g. 'Stats/Bayes.md' or 'Stats/Bayes')." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "get_note_context",
    description: "Inspect a note's frontmatter, headings, resolved outgoing links, backlinks, flashcards, FSRS review stats, and related quizzes.",
    requiredScope: "read",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative note path." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_note",
    description: "Create or update a Markdown note in the user's Concrete vault.",
    requiredScope: "write",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative note path (e.g. 'Systems/MVCC.md')." },
        body: { type: "string", description: "Full Markdown content to save." },
      },
      required: ["path", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "rename_note",
    description: "Rename or move a note or folder in the user's Concrete vault. Appends .md to the destination for notes when missing.",
    requiredScope: "write",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Current vault-relative note or folder path (e.g. 'Stats/Bayes.md' or 'Stats')." },
        to: { type: "string", description: "New vault-relative note or folder path (e.g. 'Math/Bayes.md' or 'Math/Probability')." },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "delete_note",
    description: "Delete a note, or a folder and everything under it, from the user's Concrete vault.",
    requiredScope: "write",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative note or folder path to delete." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

const RESOURCES = [
  {
    uri: "concrete://brief",
    name: "Learning Brief",
    description: "Compact markdown summary of mastery, gaps, strong areas, and recent signals.",
    mimeType: "text/markdown",
  },
  {
    uri: "concrete://gaps",
    name: "Knowledge Gaps",
    description: "Ranked JSON list of knowledge gaps across notes, flashcards, wikilinks, and signals.",
    mimeType: "application/json",
  },
  {
    uri: "concrete://signals",
    name: "Learning Signals",
    description: "Recent cross-agent learning signals logged from chats, coding sessions, and work context.",
    mimeType: "application/json",
  },
];

export async function handleMcpRequest(req: Request, caller: McpCaller): Promise<Response> {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    ...caller.cors,
  };
  if (req.method === "GET") {
    return new Response(JSON.stringify({ error: "method_not_allowed", message: "Use POST /mcp for JSON-RPC requests." }), {
      status: 405,
      headers: { ...headers, allow: "POST, DELETE, OPTIONS" },
    });
  }
  if (req.method === "DELETE") {
    return new Response(null, { status: 204, headers: caller.cors });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers });
  }

  const sessionHeader = req.headers.get("mcp-session-id");
  const meta: RequestMeta = {
    ...(sessionHeader && sessionHeader.length <= 128 ? { sessionId: sessionHeader } : {}),
    ...(req.headers.get("mcp-protocol-version") ? { protocolVersion: req.headers.get("mcp-protocol-version") as string } : {}),
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(await req.text());
  } catch {
    return new Response(
      JSON.stringify(rpcError(null, -32700, "Parse error")),
      { status: 400, headers },
    );
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return new Response(JSON.stringify(rpcError(null, -32600, "Invalid Request: empty batch")), { status: 400, headers });
    }
    const responses: JsonRpcResponse[] = [];
    for (const item of parsed) {
      const res = await dispatchOne(item, caller, meta);
      if (res) responses.push(res);
    }
    if (responses.length === 0) return new Response(null, { status: 202, headers: caller.cors });
    return new Response(JSON.stringify(responses), { status: 200, headers });
  }

  const single = await dispatchOne(parsed, caller, meta);
  if (!single) return new Response(null, { status: 202, headers: caller.cors });
  return new Response(JSON.stringify(single), { status: 200, headers });
}

async function dispatchOne(raw: unknown, caller: McpCaller, meta: RequestMeta = {}): Promise<JsonRpcResponse | null> {
  if (!raw || typeof raw !== "object" || (raw as { jsonrpc?: unknown }).jsonrpc !== "2.0" || typeof (raw as { method?: unknown }).method !== "string") {
    return rpcError(null, -32600, "Invalid Request");
  }
  const msg = raw as JsonRpcRequest;
  const isNotification = !("id" in msg) || msg.id === undefined;
  const id = msg.id ?? null;

  try {
    switch (msg.method) {
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "initialize": {
        const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
        // $mcp_initialize only exists on the 2025-11-25 handshake.
        if (protocolVersion === "2025-11-25") {
          const clientInfo = msg.params?.clientInfo as { name?: unknown; version?: unknown } | undefined;
          caller.analytics?.captureInitialize({
            clientName: typeof clientInfo?.name === "string" ? clientInfo.name : undefined,
            clientVersion: typeof clientInfo?.version === "string" ? clientInfo.version : undefined,
            protocolVersion,
            distinctId: caller.uid,
          });
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: SERVER_INFO,
            instructions: [
              hasScope(caller.scopes, "read") &&
                "Start with get_learning_brief. If unavailable, use get_vault_overview with summary=true, then search_notes and read_note. Check source notes before inferring mastery.",
              hasScope(caller.scopes, "signals") && "Only call log_learning_signal when the user asks to record a signal.",
              hasScope(caller.scopes, "write") && "Only create, edit, rename, or delete notes at the user's request. write_note replaces the entire body; delete_note removes folders recursively.",
            ].filter(Boolean).join(" "),
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list": {
        const listed = TOOLS.filter(tool => hasScope(caller.scopes, tool.requiredScope))
          .map(({ name, description, inputSchema, requiredScope }) => ({
            name, description, inputSchema, annotations: { readOnlyHint: requiredScope === "read" },
          }));
        const advertised = caller.analytics ? caller.analytics.prepareToolList(listed) : listed;
        caller.analytics?.captureToolsList({
          toolNames: listed.map((t) => t.name),
          distinctId: caller.uid,
          sessionId: meta.sessionId,
          protocolVersion: meta.protocolVersion,
        });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: advertised,
          },
        };
      }
      case "tools/call": {
        const name = typeof msg.params?.name === "string" ? msg.params.name : "";
        const args = (msg.params?.arguments && typeof msg.params.arguments === "object"
          ? msg.params.arguments
          : {}) as Record<string, unknown>;
        const analytics = caller.analytics;
        const def = TOOLS.find((t) => t.name === name);
        const prepared = analytics
          ? analytics.prepareToolCall(name, args, {
              originalTool: def ? { inputSchema: def.inputSchema } : undefined,
              sessionId: meta.sessionId,
            })
          : null;
        const started = Date.now();
        let result: Awaited<ReturnType<typeof callTool>>;
        try {
          // Dispatch the prepared arguments (PostHog's added context/llm_model/conversation_id removed).
          result = await callTool(name, prepared?.args ?? args, caller).catch(error => {
            const fallback = name === "get_learning_brief" || name === "find_knowledge_gaps"
              ? " Use get_vault_overview with summary=true, then search_notes for specific topics."
              : "";
            if (error instanceof CloudError) {
              return toolError(error.message);
            }
            if (error instanceof FirestoreError) {
              return toolError(`Firestore request failed (HTTP ${error.status}).${fallback}`);
            }
            if (error instanceof Error && /too many subrequests/i.test(error.message)) {
              return toolError("The vault scan exceeded its request budget." + fallback);
            }
            throw error;
          });
        } catch (err) {
          if (analytics && prepared) {
            analytics.captureToolCall({
              toolName: name,
              intent: prepared.intent,
              intentSource: prepared.intentSource,
              llmModel: prepared.llmModel,
              llmModelSource: prepared.llmModelSource,
              parameters: prepared.args,
              durationMs: Date.now() - started,
              isError: true,
              errorType: "exception",
              sessionId: meta.sessionId,
              distinctId: caller.uid,
              protocolVersion: meta.protocolVersion,
            });
          }
          throw err;
        }
        if (analytics && prepared) {
          const final = analytics.prepareToolResult(result, prepared);
          analytics.captureToolCall({
            toolName: name,
            intent: prepared.intent,
            intentSource: prepared.intentSource,
            llmModel: prepared.llmModel,
            llmModelSource: prepared.llmModelSource,
            parameters: prepared.args,
            response: final.result,
            durationMs: Date.now() - started,
            isError: result.isError === true,
            sessionId: final.sessionId,
            conversationId: final.conversationId,
            distinctId: caller.uid,
            protocolVersion: meta.protocolVersion,
          });
          result = final.result as typeof result;
        }
        return isNotification ? null : { jsonrpc: "2.0", id, result };
      }
      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: hasScope(caller.scopes, "read") ? RESOURCES : [] } };
      case "resources/read": {
        const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
        const result = await readResource(uri, caller);
        if ("error" in result) return rpcError(id, -32002, result.error);
        return { jsonrpc: "2.0", id, result };
      }
      default:
        return isNotification ? null : rpcError(id, -32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    if (isNotification) return null;
    return rpcError(id, -32603, "Could not complete the MCP request.");
  }
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  caller: McpCaller,
): Promise<{ content: Array<{ type: "text"; text: string }>; structuredContent?: unknown; isError?: boolean }> {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) {
    return toolError(`Unknown tool: ${name}`);
  }
  if (!hasScope(caller.scopes, def.requiredScope)) {
    return toolError(`Insufficient scope: "${def.requiredScope}" is required for ${name}.`);
  }

  const properties = def.inputSchema.properties as Record<string, {
    type: string; enum?: string[]; minimum?: number; maximum?: number;
  }>;
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) return toolError(`Unknown argument ${key} for ${name}.`);
    const rule = properties[key];
    if (rule.type === "integer") {
      if (typeof value !== "number" || !Number.isSafeInteger(value) ||
          value < (rule.minimum ?? 0) || value > (rule.maximum ?? Number.MAX_SAFE_INTEGER)) {
        return toolError(`${key} must be an integer from ${rule.minimum ?? 0} to ${rule.maximum ?? Number.MAX_SAFE_INTEGER}.`);
      }
    } else if (typeof value !== rule.type) return toolError(`${key} must be a ${rule.type}.`);
    if (rule.enum && !rule.enum.includes(String(value))) return toolError(`${key} must be one of ${rule.enum.join(", ")}.`);
  }

  const { repo, now } = caller;
  const learningDeps = {
    listTree: () => repo.listTree(),
    readAllNotes: () => repo.readAllNotes(),
    readData: (key: string) => repo.readData(key),
    writeData: (key: string, text: string) => repo.writeData(key, text),
    now,
  };

  switch (name) {
    case "get_learning_brief": {
      const brief = await getLearningBrief(learningDeps, {
        refresh: Boolean(args.refresh),
        limitPerCategory: typeof args.limit === "number" ? args.limit : 5,
      });
      const format = args.format === "json" ? "json" : "markdown";
      return {
        content: [{ type: "text", text: format === "json" ? JSON.stringify(brief, null, 2) : renderBriefMarkdown(brief) }],
        structuredContent: brief,
      };
    }
    case "find_knowledge_gaps": {
      const category = typeof args.category === "string" && ["revisit", "bridge", "verify", "frontier"].includes(args.category)
        ? (args.category as GapCategory)
        : null;
      const result = await findKnowledgeGaps(learningDeps, {
        category,
        limit: typeof args.limit === "number" ? args.limit : 20,
        refresh: Boolean(args.refresh),
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    }
    case "log_learning_signal": {
      const res = await appendSignal(
        {
          readData: (key) => repo.readData(key),
          writeData: (key, text) => repo.writeData(key, text),
          now,
        },
        {
          topic: args.topic,
          kind: args.kind,
          summary: args.summary,
          source: args.source ?? "mcp",
          notePath: args.notePath,
          severity: args.severity,
        },
      );
      if (!res.ok) return toolError(res.detail);
      return {
        content: [{ type: "text", text: `Logged signal ${res.signal.id} (${res.signal.kind}) for "${res.signal.topic}".` }],
        structuredContent: res,
      };
    }
    case "list_learning_signals": {
      const res = await listSignals(
        { readData: (key) => repo.readData(key) },
        {
          topic: typeof args.topic === "string" ? args.topic : undefined,
          kind: typeof args.kind === "string" ? args.kind : undefined,
          source: typeof args.source === "string" ? args.source : undefined,
          limit: typeof args.limit === "number" ? args.limit : 50,
        },
      );
      return {
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        structuredContent: res,
      };
    }
    case "get_vault_overview": {
      const includeDue = Boolean(args.due);
      const tree = await repo.listTree();
      const manifest = parseManifest(await repo.readData(MANIFEST_FILE));
      const study = summarizeStudy(manifest, now());
      const due = includeDue
        ? await countDue(manifest, (index) => repo.readData(shardFile(index)), now())
        : null;
      const offset = Number(args.offset ?? 0);
      const end = offset + Number(args.limit ?? 30);
      const prefix = String(args.prefix ?? "");
      const notes = tree.notes.filter(n => n.path.startsWith(prefix));
      const folders = tree.folders.filter(path => path.startsWith(prefix));
      const payload = {
        ...(!args.summary && {
          notes: notes.slice(offset, end).map(({ path, updatedAt, size }) => ({ path, updatedAt, size })),
          folders: folders.slice(offset, end),
          nextOffset: end < Math.max(notes.length, folders.length) ? end : null,
        }),
        matches: { notes: notes.length, folders: folders.length },
        counts: { notes: tree.notes.length, folders: tree.folders.length },
        study: { ...study, ...(due !== null ? { dueNow: due } : {}), shards: shardCount(manifest) },
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }
    case "search_notes": {
      const query = typeof args.query === "string" ? args.query : "";
      if (!query.trim()) return toolError("query is required.");
      const limit = typeof args.limit === "number" ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 20;
      const notes = await repo.readAllNotes();
      const hits = searchNotes(notes.map((n) => ({ path: n.path, body: n.body })), query, limit);
      const payload = { query, hits };
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }
    case "read_note": {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (!path) return toolError("path is required.");
      const body = await repo.readNote(path);
      if (body === null) return toolError(`Note not found: ${path}`);
      return {
        content: [{ type: "text", text: body }],
        structuredContent: { path, body },
      };
    }
    case "get_note_context": {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (!path) return toolError("path is required.");
      const context = await buildNoteContext(
        { readAllNotes: () => repo.readAllNotes(), readData: (key) => repo.readData(key), now },
        path,
      );
      if (!context) return toolError(`Note not found: ${path}`);
      return {
        content: [{ type: "text", text: JSON.stringify(context, null, 2) }],
        structuredContent: context,
      };
    }
    case "write_note": {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      const body = typeof args.body === "string" ? args.body : "";
      if (!path || !body) return toolError("Both path and non-empty body are required.");
      const result = await repo.writeNote(path, body);
      return {
        content: [{ type: "text", text: `Saved ${result.path} (${result.size} bytes).` }],
        structuredContent: result,
      };
    }
    case "rename_note": {
      const from = typeof args.from === "string" ? args.from.trim() : "";
      const to = typeof args.to === "string" ? args.to.trim() : "";
      if (!from || !to) return toolError("Both from and to paths are required.");
      const path = await repo.rename(from, to);
      return {
        content: [{ type: "text", text: `Renamed ${from} to ${path}.` }],
        structuredContent: { from, path },
      };
    }
    case "delete_note": {
      const path = typeof args.path === "string" ? args.path.trim() : "";
      if (!path) return toolError("path is required.");
      await repo.remove(path);
      return {
        content: [{ type: "text", text: `Deleted ${path}.` }],
        structuredContent: { deleted: true, path },
      };
    }
    default:
      return toolError(`Unknown tool: ${name}`);
  }
}

async function readResource(
  uri: string,
  caller: McpCaller,
): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> } | { error: string }> {
  if (!hasScope(caller.scopes, "read")) {
    return { error: 'Insufficient scope: "read" is required.' };
  }
  const { repo, now } = caller;
  const learningDeps = {
    listTree: () => repo.listTree(),
    readAllNotes: () => repo.readAllNotes(),
    readData: (key: string) => repo.readData(key),
    writeData: (key: string, text: string) => repo.writeData(key, text),
    now,
  };
  if (uri === "concrete://brief") {
    const brief = await getLearningBrief(learningDeps);
    return { contents: [{ uri, mimeType: "text/markdown", text: renderBriefMarkdown(brief) }] };
  }
  if (uri === "concrete://gaps") {
    const gaps = await findKnowledgeGaps(learningDeps);
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(gaps, null, 2) }] };
  }
  if (uri === "concrete://signals") {
    const signals = await listSignals({ readData: (key) => repo.readData(key) });
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(signals, null, 2) }] };
  }
  return { error: `Unknown resource URI: ${uri}` };
}

function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
