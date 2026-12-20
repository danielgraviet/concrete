# Concrete Notes MCP from an agent’s perspective

18 December 2026 · Worker 0.2.0 · POST /mcp

## Live walkthrough

A new agent can discover the server, yet still fail at the first useful task. The most important release test is whether a signed-in client can answer “What should I learn next?” with evidence from a populated workspace.

| Step | Observed | What the client should do |
| --- | --- | --- |
| Initialize without credentials | HTTP 401 with a working resource metadata URL. Both discovery documents resolved. | Start a read-only consent flow. |
| Sign in | The built-in consent form asks for a Firebase ID token. The CLI expects a token to exist already. I used a temporary Google sign-in helper. | Provide a browser sign-in button, show the account and scopes, then return to the client. Add a CLI login command. |
| Initialize and list tools | HTTP 200, then 202 for the initialized notification. Nine tools listed. | Follow the server’s instruction to start with get_learning_brief. |
| Read the brief | HTTP 200 in 352 ms, JSON-RPC error -32603. | Inspect the JSON-RPC envelope before trusting HTTP status. |
| Ask for frontier gaps | HTTP 200 in 247 ms, same error. Both tools depend on the analyzer in learning.ts. | Skip the second expensive call when the shared dependency fails. |
| Get the vault overview | Success in 106 ms. The response was 70,224 characters including both text and structured data. | Offer a summary mode with counts, folder prefixes, a cursor and a bounded page of titles. |

Times are single observations. A healthy status page checks configuration and discovery. Add a separate authenticated smoke test using a seeded workspace. Require a successful JSON-RPC result, a usable structured payload and no tool-level isError. Keep private note contents out of logs.

## Reproductions with a local read-only fixture

Use two notes. Put “Snapshot isolation. ” repeated 70 times in Database/MVCC.md and a link to [[Quorum]] in Consensus.md. Provide no cards, quizzes or signals. Run the real handleMcpRequest with scopes set to read.

| Priority | Reproduction | Acceptance test |
| --- | --- | --- |
| High | tools/list advertises write_note and log_learning_signal. Initialization tells agents to log struggles. A signal call correctly fails on scope. | Filter discovery and instructions by granted scope. Keep enforcement on every call. Make signal capture opt-in. |
| High | find_knowledge_gaps with category “frontiers” returns bridge, verify and frontier results. | Reject unknown enum values with the valid choices. Never silently expand a requested filter. |
| High | search_notes for “database isolation” returns no hits. “isolation” finds the right note. search.ts checks all terms in the path or all in the body. | Match each term across either field. Return the body line and path as evidence. |
| Medium | Both notes appear as frontier items. The analyzer counts disconnected notes as frontier candidates. | Distinguish an isolated note from a proposed new skill. Include the evidence type and a transfer exercise before inferring a knowledge gap. |
| Medium | A cold read of the brief writes .vault/learning-brief.json through the repository. | Treat caching as optional. Simulate a cache write failure and still return the computed brief with a warning. |

## Release order

1. Get the populated-vault smoke test green. Add phase timings for tree, note bodies, review shards, analysis and cache. Return a trace ID and a safe recovery hint on failure.
2. Make first-run sign-in and scope discovery work from a clean machine. Update the conflicting token instructions in server/notes-api/README.md.
3. Run the fixture above in CI. Include a regression test for a path-only term combined with a body-only term.
4. Evaluate recommendations against tasks the learner can attempt. A missing link or quiz establishes a property of the notes. It gives little evidence of what the person can build.

## Follow-up diagnosis from a second authenticated session

**P0 · The recommended first call exhausted the Worker request budget.** A second get_learning_brief returned -32603 after 236 ms with “Too many subrequests by single Worker invocation.” The gaps call shares the cold analysis path, although its exact error message was not captured.

- In server/notes-api/src/learning.ts, readLinkedCards reads every linked-card shard in parallel, defaulting to 64 when a manifest lacks a count. Analysis then reads the applicable review shards. The response limit controls how much the caller receives after analysis. Lowering it did not rescue the call.
- Count outbound requests by phase, including metadata, pagination and retries. Test an empty account, a populated account with both sets of shards, and a warm cache. Batch document reads and track changed shards. Reducing concurrency alone leaves the total call count unchanged.
- If a full analysis is unavailable, return the last successful summary with age and missing evidence, or a bounded overview. Never infer zero gaps from a failed scan.

**P0 · Six of six read_note calls failed.** Each used a path returned by the overview. All returned HTTP 200 with -32603 and “Firestore POST failed (400)” in 19–52 ms. The same failure on simple and complex filenames points toward the shared query builder.

- NotesRepo.findNote calls runQuery with limit 1. In server/notes-api/src/firestore.ts the serializer emits `{"limit":{"limit":1}}`. [Firestore StructuredQuery](https://firebase.google.com/docs/firestore/reference/rest/v1/StructuredQuery) specifies an integer. The client also places the parent in the body and posts to the root URL. Verify the parent in the URL against [Firestore runQuery](https://firebase.google.com/docs/firestore/reference/rest/v1/projects.databases.documents/runQuery). These are code findings. The generic 400 does not isolate which field caused each rejection.
- The fake in test/helpers.ts expects the root URL too. Add a contract test against the Firestore emulator with the same note path under two test users. Assert each reads its own body, an absent path returns a meaningful result, and a malformed query is reported separately. Verify against a disposable staging workspace before release.

**Recovery instructions for agents.** Inspect result.isError and error.code even on HTTP 200. If the brief fails, request the overview once. Try one small, known path. For repeated backend errors stop retrying, identify which evidence is unavailable, and ask the learner to validate topic recommendations. Keep titles and excerpts out of shared diagnostics.

## Production retest · Worker 0.3.0

After deploying the fixes, the same signed-in account returned 232 notes. The compact overview used 566 response characters. A forced cold brief completed in 507 ms, a subsequent filtered gap query completed in 59 ms with a cache hit, and six of six previously failing paths returned nonempty bodies in 25–54 ms. These are individual live samples. The temporary helper signed out when the verification finished.

[PR #132](https://github.com/danielgraviet/concrete/pull/132) includes the browser consent route and manual signed-in health check. Test these separately after the web rollout. The live retest used Firebase sign-in through the local helper.
