#!/usr/bin/env node
/**
 * Zero-dependency CLI for the Concrete Notes & Learning API.
 * Designed for humans and coding agents (Codex, Claude Code, Devin, scripts).
 *
 * Config precedence:
 *   1. Flags: --url, --token
 *   2. Env: CONCRETE_API_URL, CONCRETE_TOKEN
 *   3. File: ~/.config/concrete/config.json
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONFIG_PATH = path.join(os.homedir(), ".config", "concrete", "config.json");

function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

function writeConfigFile(data) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function usage() {
  console.log(`Usage: concrete <command> [args] [flags]

Commands:
  login --url <url> [--scopes read,signals,write]  (default read, one hour)
  config set --url <url> --token <token>
  health
  brief [--refresh] [--markdown] [--limit <n>]
  gaps [--category revisit|bridge|verify|frontier] [--limit <n>] [--refresh]
  signal <topic> --summary <text> [--kind <kind>] [--source <src>] [--note <path>] [--severity 1|2|3]
  signals [--topic <t>] [--kind <k>] [--source <src>] [--limit <n>]
  signal-delete <id>
  vault [--due]
  search <query> [--limit <n>]
  read <path>
  context <path>
  write <path> [--file <file>]   (reads stdin when --file is omitted)
  token create <label> [--scopes read,write,signals] [--days <n>]
  token list
  token revoke <id>

Global flags:
  --url <url>     API base URL (or CONCRETE_API_URL)
  --token <tok>   Bearer token (or CONCRETE_TOKEN)
  --json          Force JSON output`);
}

function getConn(flags) {
  const file = readConfigFile();
  const baseUrl = String(flags.url || process.env.CONCRETE_API_URL || file.url || "").replace(/\/+$/, "");
  const token = String(flags.token || process.env.CONCRETE_TOKEN || (file.url === baseUrl && file.token) || "");
  if (!baseUrl) {
    throw new Error("Missing API URL. Set CONCRETE_API_URL or run concrete login --url <url>");
  }
  return { baseUrl, token };
}

async function api(conn, method, route, opts = {}) {
  const headers = {};
  if (opts.auth !== false && conn.token) {
    headers.authorization = `Bearer ${conn.token}`;
  }
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`${conn.baseUrl}${route}`, {
    redirect: "error",
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (res.status === 401) throw new Error("HTTP 401: Sign in again with concrete login, or check CONCRETE_TOKEN.");
  if (!res.ok) {
    const detail = data && typeof data === "object" ? (data.message || data.detail || data.error || text) : text;
    throw new Error(`HTTP ${res.status}: ${detail}`);
  }
  return data;
}

function encodeNotePath(p) {
  return p.split("/").map(encodeURIComponent).join("/");
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function print(value, forceJson) {
  if (typeof value === "string" && !forceJson) {
    process.stdout.write(value.endsWith("\n") ? value : `${value}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  }
}

/** Public OAuth client with an ephemeral loopback callback. No refresh token on disk. */
async function login(conn, scopes) {
  const base = new URL(conn.baseUrl);
  if (base.origin !== conn.baseUrl || (base.protocol !== "https:" &&
      !(base.protocol === "http:" && ["localhost", "127.0.0.1"].includes(base.hostname)))) {
    throw new Error("Use an HTTPS server origin or a local development URL.");
  }
  const requested = scopes.split(/[ ,]+/).filter(Boolean);
  if (!requested.length || requested.some(s => !["read", "write", "signals"].includes(s))) {
    throw new Error("Choose scopes from read, write, signals.");
  }
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = `127.0.0.1:${server.address().port}`;
  const redirect_uri = `http://${host}/callback`;
  let timer;
  try {
    const { client_id } = await api(conn, "POST", "/oauth/register", {
      auth: false, body: { client_name: "Concrete CLI", redirect_uris: [redirect_uri] },
    });
    const params = new URLSearchParams({
      response_type: "code", client_id, redirect_uri, state, scope: requested.join(" "),
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Login timed out. Run concrete login again.")), 180000);
      server.on("request", (req, res) => {
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-type", "text/plain");
        let callback;
        try { callback = new URL(req.url, redirect_uri); }
        catch { res.writeHead(400).end("Invalid callback."); return; }
        if (req.method !== "GET" || req.headers.host !== host || callback.origin !== `http://${host}` ||
            callback.pathname !== "/callback" || callback.searchParams.get("state") !== state) {
          res.writeHead(400).end("Invalid callback.");
          return;
        }
        const result = callback.searchParams.get("code");
        if (!result || callback.searchParams.has("error")) {
          res.end("Connection cancelled.");
          reject(new Error("Access denied."));
          return;
        }
        res.end("Return to the terminal to confirm login. You can close this tab.");
        resolve(result);
      });
      console.error(`Open this URL in your browser to authorize Concrete CLI:\n${base.origin}/oauth/authorize?${params}`);
    });
    const grant = await api(conn, "POST", "/oauth/token", {
      auth: false, body: { grant_type: "authorization_code", client_id, code, redirect_uri, code_verifier: verifier },
    });
    if (!grant.access_token) throw new Error("No access token returned.");
    writeConfigFile({ url: base.origin, token: grant.access_token });
    print({ ok: true, scopes: grant.scope, expiresInSeconds: grant.expires_in }, true);
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const [cmd, sub, arg] = positionals;
  const forceJson = Boolean(flags.json);

  if (!cmd || cmd === "help" || flags.help) {
    usage();
    return;
  }

  if (cmd === "config" && sub === "set") {
    const existing = readConfigFile();
    const next = {
      url: flags.url ? String(flags.url).replace(/\/+$/, "") : existing.url,
      token: flags.token ? String(flags.token) : flags.url && flags.url !== existing.url ? undefined : existing.token,
    };
    writeConfigFile(next);
    print({ ok: true, configPath: CONFIG_PATH, url: next.url, hasToken: Boolean(next.token) }, true);
    return;
  }

  const conn = getConn(flags);

  switch (cmd) {
    case "login": return login(conn, String(flags.scopes ?? "read"));
    case "health": {
      print(await api(conn, "GET", "/health", { auth: false }), true);
      return;
    }
    case "brief": {
      const qs = new URLSearchParams();
      if (flags.refresh) qs.set("refresh", "true");
      if (flags.limit) qs.set("limit", String(flags.limit));
      if (flags.markdown && !forceJson) qs.set("format", "markdown");
      const q = qs.toString();
      print(await api(conn, "GET", `/v1/brief${q ? `?${q}` : ""}`), forceJson);
      return;
    }
    case "gaps": {
      const qs = new URLSearchParams();
      if (flags.category) qs.set("category", String(flags.category));
      if (flags.limit) qs.set("limit", String(flags.limit));
      if (flags.refresh) qs.set("refresh", "true");
      const q = qs.toString();
      print(await api(conn, "GET", `/v1/gaps${q ? `?${q}` : ""}`), true);
      return;
    }
    case "signal": {
      const topic = positionals.slice(1).join(" ").trim();
      if (!topic || !flags.summary) {
        throw new Error('Usage: concrete signal <topic> --summary <text> [--kind gap] [--source cli]');
      }
      const body = {
        topic,
        summary: String(flags.summary),
        kind: flags.kind ? String(flags.kind) : "gap",
        source: flags.source ? String(flags.source) : "cli",
        ...(flags.note ? { notePath: String(flags.note) } : {}),
        ...(flags.severity ? { severity: Number(flags.severity) } : {}),
      };
      print(await api(conn, "POST", "/v1/signals", { body }), true);
      return;
    }
    case "signals": {
      const qs = new URLSearchParams();
      if (flags.topic) qs.set("topic", String(flags.topic));
      if (flags.kind) qs.set("kind", String(flags.kind));
      if (flags.source) qs.set("source", String(flags.source));
      if (flags.limit) qs.set("limit", String(flags.limit));
      const q = qs.toString();
      print(await api(conn, "GET", `/v1/signals${q ? `?${q}` : ""}`), true);
      return;
    }
    case "signal-delete": {
      if (!sub) throw new Error("Usage: concrete signal-delete <id>");
      print(await api(conn, "DELETE", `/v1/signals/${encodeURIComponent(sub)}`), true);
      return;
    }
    case "vault": {
      const q = flags.due ? "?due=true" : "";
      print(await api(conn, "GET", `/v1/vault${q}`), true);
      return;
    }
    case "search": {
      const query = positionals.slice(1).join(" ").trim();
      if (!query) throw new Error("Usage: concrete search <query>");
      const qs = new URLSearchParams({ q: query });
      if (flags.limit) qs.set("limit", String(flags.limit));
      print(await api(conn, "GET", `/v1/search?${qs}`), true);
      return;
    }
    case "read": {
      if (!sub) throw new Error("Usage: concrete read <path>");
      const res = await api(conn, "GET", `/v1/notes/${encodeNotePath(sub)}${forceJson ? "" : "?raw=true"}`);
      print(res, forceJson);
      return;
    }
    case "context": {
      if (!sub) throw new Error("Usage: concrete context <path>");
      print(await api(conn, "GET", `/v1/notes/${encodeNotePath(sub)}/context`), true);
      return;
    }
    case "write": {
      if (!sub) throw new Error("Usage: concrete write <path> [--file <file>]");
      const content = flags.file ? fs.readFileSync(String(flags.file), "utf8") : await readStdin();
      if (!content) throw new Error("Refusing to write empty note body.");
      print(await api(conn, "PUT", `/v1/notes/${encodeNotePath(sub)}`, { body: { body: content } }), true);
      return;
    }
    case "token": {
      if (sub === "list") {
        print(await api(conn, "GET", "/v1/tokens"), true);
        return;
      }
      if (sub === "create") {
        if (!arg) throw new Error("Usage: concrete token create <label> [--scopes read,write,signals] [--days <n>]");
        const body = {
          label: arg,
          ...(flags.scopes ? { scopes: String(flags.scopes).split(",").map((s) => s.trim()).filter(Boolean) } : {}),
          ...(flags.days ? { expiresInDays: Number(flags.days) } : {}),
        };
        print(await api(conn, "POST", "/v1/tokens", { body }), true);
        return;
      }
      if (sub === "revoke") {
        if (!arg) throw new Error("Usage: concrete token revoke <id>");
        print(await api(conn, "DELETE", `/v1/tokens/${encodeURIComponent(arg)}`), true);
        return;
      }
      throw new Error("Usage: concrete token <create|list|revoke>");
    }
    default:
      throw new Error(`Unknown command: ${cmd}. Run "concrete --help" for usage.`);
  }
}

main().catch((err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
