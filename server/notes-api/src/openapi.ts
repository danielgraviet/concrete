/**
 * OpenAPI 3.1.0 specification generator for Concrete Notes API.
 * Import `/openapi.json` directly into ChatGPT Custom GPT Actions, Postman,
 * or any HTTP client generator.
 */

import { AGENT_SCOPES } from "./scopes";
import { SIGNAL_KINDS } from "./signals";

export function buildOpenApiSpec(serverUrl: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "Concrete Notes & Learning API",
      version: "0.3.0",
      description:
        "Vendor-neutral HTTP API for reading Concrete notes, analyzing knowledge gaps, receiving cross-agent learning signals, and serving a compact learning brief to any LLM or agent.",
    },
    servers: [{ url: serverUrl }],
    security: [{ bearerAuth: [] }, { oauth2: ["read"] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Personal Access Token (cnt_pat_...), OAuth access token (cnt_oa_...), or Firebase ID token.",
        },
        oauth2: {
          type: "oauth2",
          flows: {
            authorizationCode: {
              authorizationUrl: `${serverUrl}/oauth/authorize`,
              tokenUrl: `${serverUrl}/oauth/token`,
              scopes: Object.fromEntries(AGENT_SCOPES.map((s) => [s, `Concrete ${s} access`])),
            },
          },
        },
      },
      schemas: {
        LearningSignal: {
          type: "object",
          properties: {
            id: { type: "string" },
            topic: { type: "string" },
            kind: { type: "string", enum: [...SIGNAL_KINDS] },
            summary: { type: "string" },
            source: { type: "string" },
            notePath: { type: ["string", "null"] },
            severity: { type: "integer", minimum: 1, maximum: 3 },
            createdAt: { type: "string", format: "date-time" },
          },
        },
        GapItem: {
          type: "object",
          properties: {
            id: { type: "string" },
            category: { type: "string", enum: ["revisit", "bridge", "verify", "frontier"] },
            topic: { type: "string" },
            score: { type: "integer", minimum: 1, maximum: 100 },
            reasons: { type: "array", items: { type: "string" } },
            notePaths: { type: "array", items: { type: "string" } },
            suggestedAction: { type: "string" },
            signalCount: { type: "integer" },
            lastSeenAt: { type: ["string", "null"] },
          },
        },
      },
    },
    paths: {
      "/health": {
        get: {
          operationId: "getHealth",
          summary: "Check API and vault availability",
          security: [],
          responses: { "200": { description: "Health status" } },
        },
      },
      "/v1/brief": {
        get: {
          operationId: "getLearningBrief",
          summary: "Get compact learning brief (mastery, gaps, strong areas, recent signals)",
          parameters: [
            { name: "refresh", in: "query", schema: { type: "boolean" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 25 } },
            { name: "format", in: "query", schema: { type: "string", enum: ["json", "markdown"] } },
          ],
          responses: {
            "200": { description: "Learning brief (JSON or Markdown)" },
          },
        },
      },
      "/v1/gaps": {
        get: {
          operationId: "findKnowledgeGaps",
          summary: "List ranked knowledge gaps",
          parameters: [
            { name: "category", in: "query", schema: { type: "string", enum: ["revisit", "bridge", "verify", "frontier"] } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } },
            { name: "refresh", in: "query", schema: { type: "boolean" } },
          ],
          responses: {
            "200": { description: "Ranked gap list" },
          },
        },
      },
      "/v1/signals": {
        get: {
          operationId: "listLearningSignals",
          summary: "List logged cross-agent learning signals",
          parameters: [
            { name: "topic", in: "query", schema: { type: "string" } },
            { name: "kind", in: "query", schema: { type: "string", enum: [...SIGNAL_KINDS] } },
            { name: "source", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200 } },
          ],
          responses: { "200": { description: "Signals list" } },
        },
        post: {
          operationId: "logLearningSignal",
          summary: "Log a learning signal (confusion, question, gap, mastered, work_context, study_note)",
          security: [{ bearerAuth: [] }, { oauth2: ["signals"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["topic", "summary"],
                  properties: {
                    topic: { type: "string" },
                    kind: { type: "string", enum: [...SIGNAL_KINDS] },
                    summary: { type: "string" },
                    source: { type: "string" },
                    notePath: { type: "string" },
                    severity: { type: "integer", minimum: 1, maximum: 3 },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Created signal" } },
        },
      },
      "/v1/signals/{id}": {
        delete: {
          operationId: "deleteLearningSignal",
          summary: "Delete a logged learning signal by id",
          security: [{ bearerAuth: [] }, { oauth2: ["signals"] }],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Deleted" }, "404": { description: "Not found" } },
        },
      },
      "/v1/vault": {
        get: {
          operationId: "getVaultOverview",
          summary: "Vault orientation and study summary",
          parameters: [{ name: "due", in: "query", schema: { type: "boolean" } }],
          responses: { "200": { description: "Vault overview" } },
        },
      },
      "/v1/search": {
        get: {
          operationId: "searchNotes",
          summary: "Search notes by keyword",
          parameters: [
            { name: "q", in: "query", required: true, schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 50 } },
          ],
          responses: { "200": { description: "Search hits" } },
        },
      },
      "/v1/notes": {
        get: {
          operationId: "listNotes",
          summary: "List all notes and folders",
          responses: { "200": { description: "Tree listing" } },
        },
        post: {
          operationId: "createNote",
          summary: "Create a new note",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: { name: { type: "string" }, body: { type: "string" } },
                },
              },
            },
          },
          responses: { "201": { description: "Created note path" } },
        },
      },
      "/v1/notes/{path}": {
        get: {
          operationId: "readNote",
          summary: "Read a note's markdown",
          parameters: [
            { name: "path", in: "path", required: true, schema: { type: "string" } },
            { name: "raw", in: "query", schema: { type: "boolean" } },
          ],
          responses: { "200": { description: "Note content" }, "404": { description: "Not found" } },
        },
        put: {
          operationId: "writeNote",
          summary: "Create or update a note",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          parameters: [{ name: "path", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["body"],
                  properties: { body: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Saved note metadata" } },
        },
        delete: {
          operationId: "deleteNote",
          summary: "Delete a note or folder",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          parameters: [{ name: "path", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Deleted" }, "404": { description: "Not found" } },
        },
      },
      "/v1/notes/{path}/context": {
        get: {
          operationId: "getNoteContext",
          summary: "Get full parsed context for one note (frontmatter, links, cards, quizzes)",
          parameters: [{ name: "path", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Note context" }, "404": { description: "Not found" } },
        },
      },
      "/v1/rename": {
        post: {
          operationId: "renamePath",
          summary: "Rename or move a note or folder",
          security: [{ bearerAuth: [] }, { oauth2: ["write"] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["from", "to"],
                  properties: { from: { type: "string" }, to: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "Renamed path" } },
        },
      },
      "/v1/tokens": {
        get: {
          operationId: "listTokens",
          summary: "List Personal Access Tokens (requires admin scope / Firebase ID token)",
          responses: { "200": { description: "Token metadata list" } },
        },
        post: {
          operationId: "createToken",
          summary: "Create a scoped Personal Access Token (plaintext returned once)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["label"],
                  properties: {
                    label: { type: "string" },
                    scopes: { type: "array", items: { type: "string", enum: [...AGENT_SCOPES] } },
                    expiresInDays: { type: ["integer", "null"], minimum: 1 },
                  },
                },
              },
            },
          },
          responses: { "201": { description: "Created token" } },
        },
      },
      "/v1/tokens/{id}": {
        delete: {
          operationId: "revokeToken",
          summary: "Revoke a Personal Access Token",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Revoked" }, "404": { description: "Not found" } },
        },
      },
    },
  };
}
