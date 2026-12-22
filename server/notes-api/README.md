# Concrete Notes API

A Cloudflare Worker that exposes the notes in your Concrete **cloud workspace** (Firestore) over plain HTTP, so a terminal agent — or any script — can read, search, and edit notes without the web app and without a browser.

The web app reaches Firestore through the client SDK and security rules. An agent in your terminal has no Google sign-in popup and no React runtime, which is exactly why agents end up doing slow, clunky browser automation. This worker is the missing path:

```
Terminal agent → HTTP + Firebase ID token → this worker → Firestore (same docs the app uses)
```

It is a sibling of [`../ai-proxy`](../ai-proxy/README.md) and copies its security model:

1. Every `/v1/*` request must carry `Authorization: Bearer <Firebase ID token>` (the same token the web app sends to the AI proxy). The worker verifies it against Google's public keys.
2. The caller's uid **is** the workspace. Every operation touches only `users/{uid}/…`. There is no workspace parameter to abuse.
3. The worker reaches Firestore with a **service account** (REST API), which bypasses security rules — so the worker's own checks are the security boundary. Treat the `FIREBASE_SERVICE_ACCOUNT` secret like a database password.

## Firestore layout (owned by the app, read here)

Mirrors `src/backend/cloud/firebase/FirebaseCloudRepository.ts`:

```
users/{uid}/notes/{noteId}     { path, body, updatedAt, size }
users/{uid}/folders/{encPath}  { path }
users/{uid}/data/{encKey}      { key, text, updatedAt, parts }    ← head (latest chunk)
users/{uid}/data/{encKey}~{n}  { key, text, updatedAt, part: n }  ← sealed append chunks
```

Notes are addressed by their vault-relative `path` **field** (`Stats/Bayes.md`), not their doc id — the API does the lookup for you.

Schema semantics (frontmatter, `[[wikilinks]]`, `Q :: A` cards, quiz markdown, `.vault/srs-v2-*` review shards) are not re-implemented here. The worker **imports the app's own parsers** from `../../../src/…`, so `context` and the UI can never disagree about what a note contains.

## Setup

```sh
cd server/notes-api
npm install
npm test          # includes loopback HTTP tests
```

### 1. Service account key

Firebase console → Project settings → Service accounts → **Generate new private key**. This key can read/write all Firestore data server-side.

If reads come back 403, grant the account Firestore access:

```sh
gcloud projects add-iam-policy-binding concrete-e17d0 \
  --member "serviceAccount:EMAIL_FROM_THE_JSON" \
  --role roles/datastore.user
```

### 2. Configure

- **Deployed**: `npx wrangler secret put FIREBASE_SERVICE_ACCOUNT` — paste the **entire JSON file contents on one line**:

  ```sh
  node -e "console.log(JSON.stringify(require('/path/to/service-account.json')))"
  ```

- **Local dev**: copy `.dev.vars.example` to `.dev.vars` (gitignored) and do the same there.
- **Against the emulator** instead of production: set `FIRESTORE_API_BASE=http://127.0.0.1:8080` and start `npx firebase emulators:start --only firestore`. The emulator ignores auth, so no service account is needed. Great for trying the API without touching real data.

`FIREBASE_PROJECT_ID` and `ALLOWED_ORIGINS` live in `wrangler.toml`. Without a service account (and not on the emulator) every `/v1/*` route answers `503 vault_unavailable`, and `/health` reports `"vault": false`.

### 3. Deploy

```sh
npm run deploy     # wrangler deploy
```

## Connect an agent

Add the deployed Worker URL with `/mcp` as a remote MCP server. Choose OAuth and start with `read`. Check the account, callback origin and requested permissions in Concrete before approving. A client name is self-reported. Only enable `signals` for deliberate learning updates or `write` for editing.

For the CLI, run `node bin/concrete.mjs login --url https://<worker>` on the machine with your browser. Open the printed link within three minutes. The callback listens only on loopback and checks state. The CLI uses PKCE, defaults to read access, and stores only the one-hour access token and URL in `~/.config/concrete/config.json`. Run login again when it expires. Environment variables and explicit flags override that file.

Set `VITE_NOTES_API_URL` in the web build and point `CONCRETE_APP_URL` at that app. The Worker checks the `X-Concrete-Consent` response header on `HEAD /connect` before offering browser authorization. The previous manual approval form remains available during a rolling update. Never share an ID token with an agent.

## Reading a workspace

Start with `get_learning_brief`. Check HTTP status, JSON-RPC errors and `result.isError`. If analysis fails, call `get_vault_overview` with `{"summary":true}`, then `search_notes` and `read_note`. An isolated note is evidence about linking, not the learner’s ability.

The overview defaults to 30 entries per list. Use `prefix` to filter, then pass `nextOffset` as `offset` until it is null. Keep the prefix and limit unchanged. Counts describe the full vault and matches describe the filtered lists.

For end-to-end verification, sign in and use **Test agent** on the web app’s `/health` page. It reads one note when available, rebuilds the brief and checks gaps. It never displays the contents. Automatic health polling does not perform these reads.

## HTTP API

Every `/v1/*` endpoint requires the bearer token. Errors are stable JSON: `{ "error": "not_found" | "conflict" | "invalid_path" | "payload_too_large" | "unauthorized" | "rate_limited" | "vault_unavailable" | "internal_error", "message": "…" }`.

A burst limiter (30 requests/minute, 3 concurrent per user) protects Firestore's free-tier reads.

### `GET /health`

```json
{ "ok": true, "vault": true }
```

### `GET /v1/vault` — orientation

The whole workspace at a glance. `?due=true` additionally counts cards due for review now — it reads every srs shard (64 docs on a standard vault), so leave it off unless you want it.

```json
{
  "notes": [{ "path": "Stats/Bayes.md", "updatedAt": "2026-12-11T…", "size": 812 }],
  "folders": ["Stats"],
  "counts": { "notes": 12, "folders": 3 },
  "study": { "streakDays": 4, "daysStudied": 11, "totalReviews": 96, "lastStudyDay": "2026-12-11", "shards": 64 }
}
```

`streakDays` is the app's lenient streak: every recorded study day counts; missed days don't reset it.

### `GET /v1/notes` — list

```json
{ "notes": [{ "id": "nXk…", "path": "Stats/Bayes.md", "updatedAt": "…", "size": 812 }], "folders": ["Stats"] }
```

### `GET /v1/notes/{path}` — read

Paths are URL-encoded (`Stats/Bayes.md` → `/v1/notes/Stats/Bayes.md`). The `.md` extension is optional on reads. `?raw=true` returns plain markdown (`text/markdown`) instead of JSON.

```json
{ "path": "Stats/Bayes.md", "body": "# Bayes\n\nThe {{Bayes theorem}} updates beliefs…\n" }
```

### `PUT /v1/notes/{path}` — upsert

```sh
curl -X PUT "$URL/v1/notes/Stats/Bayes.md" \
  -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d '{ "body": "# Bayes\n\nThe {{Bayes theorem}} updates beliefs with evidence.\n" }'
```

Creates the note (and its folders) when missing, updates in place when present. A bare name (`Stats/Bayes`) writes to `Stats/Bayes.md`. Bodies above 900 KB (the app's per-note cloud limit) are rejected with 413.

### `POST /v1/notes` — create

Like the app's "New note": default body `# Title`, 409 when it already exists.

```json
{ "name": "Stats/Bayes" }        → 201 { "path": "Stats/Bayes.md" }
{ "name": "X", "body": "# Custom" }
```

### `DELETE /v1/notes/{path}` — delete

Deletes a note, or a folder and everything under it. 404 when nothing exists at the path.

### `POST /v1/rename` — move

```json
{ "from": "Stats", "to": "Math/Probability" }   → { "path": "Math/Probability" }
```

Moves a note (`.md` appended to `to` when missing) or a folder with every child. 409 when the destination exists; 400 when moving a folder into itself.

### `GET /v1/search?q=…&limit=20` — search

Case-insensitive; every whitespace-separated term must appear in the path or body. All-terms-in-path hits rank first.

```json
{ "query": "bayes posterior", "hits": [{ "path": "Stats/Bayes.md", "title": "Bayes", "line": 7, "snippet": "…The posterior ∝ likelihood…" }] }
```

`line` is 0-based in the raw stored markdown (frontmatter included) — the same numbering `GET /v1/notes/{path}` returns.

### `GET /v1/notes/{path}/context` — the agent endpoint

Everything an agent needs to understand one note, in one call:

```json
{
  "path": "Stats/Bayes.md",
  "title": "Bayes",
  "frontmatter": { "type": "note" },
  "headings": [{ "level": 1, "text": "Bayes", "line": 5 }],
  "outgoingLinks": [{ "target": "Ideas", "alias": null, "resolvedPath": "Ideas.md" }],
  "backlinks": [{ "path": "Ideas.md", "line": 2, "snippet": "Back to [[Bayes]]…" }],
  "cards": {
    "cardCount": 2, "inReview": 2, "due": 1, "newCards": 0, "nextDueIso": "2026-12-13T04:00:00.000Z",
    "cards": [
      { "id": "…", "kind": "cloze", "preview": "The {{Bayes theorem}} updates…", "line": 7,
        "active": true, "inReview": true, "dueIso": "2026-12-12T01:00:00.000Z", "state": 2,
        "reps": 4, "lapses": 1, "orphaned": false }
    ]
  },
  "quiz": null,
  "relatedQuizzes": [{ "path": "Quiz Bayes.md", "enabled": true }]
}
```

- `cards` uses the app's card parser: `Q :: A`, `Q ::: A` (reversible), `{{cloze}}` blanks, `?` multi-line, `?mcq` blocks. Per-card FSRS state (due, reps, lapses) is joined from the exact srs shards those cards live in — a handful of doc reads, not the whole vault.
- Quiz notes (`type: quiz` frontmatter) get `quiz`: question count, types, rubric, source, and whether every question is in the review rotation (`enabled` — the app's quiz toggle). A quiz's questions are only "active" cards when the quiz is enabled or a question was enrolled (missed).
- `relatedQuizzes` lists quizzes generated from this note (`source:` frontmatter).
- Path lookup is lenient: exact → `+.md` → case-insensitive full path.

## Cost model

Firestore on the free plan allows 50k reads/day. What each endpoint spends:

| Endpoint | Reads |
| --- | --- |
| `GET /v1/notes`, `GET /v1/vault` | one per note + one per folder doc (same as the app's tree load) |
| `GET /v1/notes/{path}` | 1 (path lookup) + 1 |
| `PUT`, `DELETE`, `POST /v1/notes`, `POST /v1/rename` | 1–3 (+ 1 per moved child for folder renames) |
| `GET /v1/search`, `GET …/context` | one per note (full listing) + a few (`context`: manifest + targeted shards) |
| `GET /v1/vault?due=true` | + one per srs shard (64) |

The web app pays comparable costs per session; this worker is a second client, not an amplification.

## Design notes

- **No `ws` parameter anywhere.** The verified uid is the workspace; cross-user access is impossible by construction.
- **Write semantics mirror the app's repo**, including the same path rules (`normalizePath`), the same 900 KB limit, the same check-then-create behavior (Firestore cannot enforce path uniqueness; the app has the same tiny race).
- **Service-account tokens are cached** per isolate until a minute before expiry, so most requests pay zero auth latency.
- Line numbers everywhere refer to the raw stored markdown (frontmatter included) — matching what `GET /v1/notes/{path}` returns, unlike the app's search palette which strips frontmatter.

## Limitations (v1)

- No `watch`/push; poll `GET /v1/notes` or `GET /v1/brief` when the agent needs fresh state.
- CLI login requires a browser on the same machine. Remote agents can use OAuth directly.

## Option B: Unified Learning API, Auth, Remote MCP, OpenAPI, & CLI

### Auth (Firebase ID token, PAT, or OAuth 2.1)

- **Firebase ID token** — full owner scopes (`read`, `write`, `signals`, `admin`).
- **Personal Access Tokens (`cnt_pat_...`)** — SHA-256 hashed in top-level Firestore `api_tokens/{hash}` (plaintext returned once, denied to client SDKs by `firestore.rules`). Manage via `GET/POST /v1/tokens` and `DELETE /v1/tokens/{id}` (`admin` scope only — PATs cannot mint or revoke tokens).
- **OAuth 2.1 + PKCE (`cnt_oa_...` / `cnt_or_...`)** — standards-compliant discovery & registration for ChatGPT/Claude Remote MCP and Custom GPT Actions:
  - `GET /.well-known/oauth-protected-resource` (RFC 9728)
  - `GET /.well-known/oauth-authorization-server` (RFC 8414)
  - `POST /oauth/register` (RFC 7591 dynamic client registration)
  - `GET/POST /oauth/authorize` (PKCE S256 consent screen + JSON mode)
  - `POST /oauth/token` (`authorization_code` + rotating `refresh_token`)
  - `POST /oauth/revoke` (RFC 7009)
  - Unauthenticated requests to `/v1/*` and `/mcp` return `401` with `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.

### Learning intelligence endpoints

- `GET /v1/brief` (`?refresh=true&limit=5&format=json|markdown`) — compact snapshot with `revisit`, `bridge`, `verify`, `frontier`, `strongAreas`, and `recentSignals`. Scans note-native, quiz, and linked cards (`.vault/cards-v2-*`), joins FSRS state, and caches in `.vault/learning-brief.json` keyed by vault/signal fingerprint + 10-minute TTL.
- `GET /v1/gaps` (`?category=revisit|bridge|verify|frontier&limit=20&refresh=true`) — ranked knowledge gap list.
- `GET /v1/signals`, `POST /v1/signals`, `DELETE /v1/signals/{id}` — cross-agent write-back stored in `.vault/learning-signals.json` (capped at 1,000 entries). Kinds: `confusion`, `question`, `gap`, `mastered`, `work_context`, `study_note`. A later `mastered` signal clears prior open signals for the same topic.

### Remote MCP & OpenAPI

- `POST /mcp` — Streamable HTTP MCP (JSON-RPC 2.0) exposing 11 scope-checked tools (`get_learning_brief`, `find_knowledge_gaps`, `log_learning_signal`, `list_learning_signals`, `get_vault_overview`, `search_notes`, `read_note`, `get_note_context`, `write_note`, `rename_note`, `delete_note`) and 3 resources (`concrete://brief`, `concrete://gaps`, `concrete://signals`).
- `GET /openapi.json` — OpenAPI 3.1.0 spec for Custom GPT Actions and client generators.

### CLI (`bin/concrete.mjs`)

```sh
node server/notes-api/bin/concrete.mjs login --url https://<worker> --scopes read,signals
node server/notes-api/bin/concrete.mjs brief --markdown
node server/notes-api/bin/concrete.mjs gaps --category bridge
node server/notes-api/bin/concrete.mjs signal "Postgres MVCC" --kind confusion --summary "Mixed up snapshot isolation" --source codex
```

## Deploy checklist

1. `npx wrangler secret put FIREBASE_SERVICE_ACCOUNT` (one-line JSON).
2. `npm run deploy`.
3. `curl https://concrete-notes-api.<subdomain>.workers.dev/health` → `{"ok":true,"vault":true}`.
4. Try a read with a fresh ID token.
