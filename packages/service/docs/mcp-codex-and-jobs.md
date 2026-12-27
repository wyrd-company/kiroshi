# MCP tools, Codex session binding and background jobs

This guide documents how the Kiroshi Controller exposes explicitly registered plugin tools over MCP, how local coding-agent stdio adapters bind Codex tool calls to approved thread sessions, and how the Controller schedules and recovers shared, per-user and Agent-specific background jobs.

## MCP server endpoint (`/mcp`)

The Controller serves a Model Context Protocol (MCP) JSON-RPC 2.0 Streamable HTTP endpoint at `/mcp` on the Controller's origin. Desktop's signed frontend proxy excludes `/mcp`, and the endpoint enforces the same host, page-origin and `Authorization: Bearer` checks as `/api/`.

- **Explicit registration only:** Only backend operations that declare a `tool: { name, target }` object in `kiroshi.backend.operations` are exposed through MCP. Operations without an explicit `tool` declaration are never listed by `tools/list` and are rejected by `tools/call` with `unknown_operation`.
- **Deterministic tool names:** Each registered tool is published as `<pluginId>__<tool.name>` (for example `example.mcp__read-note`), carrying its `inputSchema` and Kiroshi metadata without exposing internal credentials or target selectors in model arguments.
- **Unified dispatcher and error parity:** Every `tools/call` routes through the Controller's unified authenticated operation dispatcher (`POST /api/v1/calls` path), returning the exact same `CallResult` or `ApiError` (`unauthenticated`, `denied`, `unavailable`, `invalid_input`, `interrupted`, `cancelled`, `timeout`, `backend_failed`, `invalid_reply` or `<pluginId>/<code>`) in `structuredContent`.
- **Controller-filtered discovery:** `tools/list` returns only tools currently usable by the caller (startup-validated, trusted, enabled, granted for both package `required` and operation `access`, assigned, compatible, exposure-confirmed and active on their declared target).
- **Context-free vs thread-bound tools:** A caller authenticated with a Kiroshi user session (`kiroshi_`) lacks verified thread scope, so `tools/list` exposes only context-free Controller tools (`thread: "none"`, `tool.target: "controller"`) and calling thread-bound tools fails with `invalid_input` (`thread_context_missing`) or `denied` (`thread_context_required`). A caller authenticated with an approved thread session (`kthread_`) sees only its usable approved tools via `GET /api/v1/operations` and `/mcp` `tools/list`, and is denied `GET /api/v1/availability` and `GET /api/v1/assignment` with `403 denied` (`outside_session_scope`).

### Client setup

Configure any MCP HTTP client to send JSON-RPC 2.0 `POST` requests to `<controller-origin>/mcp` with `Authorization: Bearer <kiroshi_ or kthread_ token>` and `Content-Type: application/json`:

```sh
curl -sS -X POST http://127.0.0.1:3780/mcp \
  -H "Authorization: Bearer <session-token>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Codex tool binding and local stdio adapter

Coding agents such as Codex run on a T3 Code server's host alongside the local stdio adapter (`kiroshi-service mcp-adapter`). The coding agent, the local stdio adapter and a Kiroshi Agent are distinct processes: the adapter speaks MCP JSON-RPC 2.0 over stdin/stdout to Codex and calls the Controller's HTTP API using an approved thread session.

### Supported transport matrix

| Transport | Credential | Verified thread context | Discoverable tools |
| --- | --- | --- | --- |
| Local Codex stdio adapter (`kiroshi-service mcp-adapter`) | `kadapter_` in OS keychain to request approval; approved `kthread_` in keychain for calls | Yes: `(userId, environmentId, threadId)` bound at approval and checked against `T3CODE_THREAD_ID` | Usable approved tools (`controller` and `thread-server`) via `GET /api/v1/operations` only |
| Direct HTTP MCP (`/mcp`) with thread session | `kthread_` bearer token | Yes: bound `(userId, environmentId, threadId)` | Usable approved tools (`controller` and `thread-server`) |
| Direct HTTP MCP (`/mcp`) with user session | `kiroshi_` bearer token | No (context-free transport) | Usable context-free Controller tools (`thread: "none"`, `tool.target: "controller"`) only |
| Unauthenticated / stock T3 Code connection | None / stock session | No | None (stock workflows stay unaffected without Kiroshi) |

### Adapter registration, approval, renewal and revocation

1. **Register the adapter:** A signed-in user registers a local adapter for one paired server via `POST /api/adapters` (`{ name, environmentId }`). The Controller verifies the user holds a pairing with `environmentId` and returns a `kadapter_` credential once (stored as a SHA-256 digest in `<state>/controller/adapters.json`). The adapter stores `kadapter_` in the OS keychain (`security` on macOS, `secret-tool` on Linux, or a strict mode-600 private file via `--mcp-adapter-keychain`). A `kadapter_` credential can only request and claim thread sessions; it cannot call operations or renew sessions.
2. **Request approval:** The adapter reads `T3CODE_THREAD_ID` from its process environment and posts `{ threadId, tools, ttlMs }` to `POST /api/thread-sessions/requests` with `Authorization: Bearer <kadapter_...>`. The Controller derives `userId` and `environmentId` from the adapter registration and rejects any conflicting `environmentId` with `400 invalid_input` (`target_conflict`). A thread session lasts 15 minutes unless `ttlMs` asks for another time, and 12 hours at most, or `session-ttl` when that is shorter.
3. **User approval or denial:** The signed-in user inspects `GET /api/thread-sessions/requests`, which displays the exact `adapterName`, paired `environmentId`, `threadId`, requested `tools` and `proposedExpiresAt`, then calls `POST /api/thread-sessions/requests/<requestId>/approve` or `/deny`. Only the owning user can approve or deny.
4. **Single-use claim and keychain binding:** The adapter collects the approved `kthread_` token once via `POST /api/thread-sessions/requests/<requestId>/claim` and stores it in its keychain keyed by `(adapterId, threadId)`. Resumed sessions reload that exact credential; switching the visible `T3CODE_THREAD_ID` refuses reuse and requires fresh approval.
5. **Renewal within approved end time:** While a `kthread_` token is still valid, the adapter may exchange it via `POST /api/thread-sessions/renew` for a rotated token with the exact same `(userId, environmentId, threadId, tools)` scope after the Controller rechecks pairing validity. Renewal rotates the token, revokes the superseded token, rejects scope changes and never extends `approvedExpiresAt`. Expiry, revocation (`DELETE /api/thread-sessions/<sessionId>`) or any scope change requires fresh user approval.
6. **Discovery and nested `plugin.invoke`:** The adapter discovers usable approved tools strictly via `GET /api/v1/operations` and never requests `/api/v1/availability` or `/api/v1/assignment`. Tool calls invoke `POST /api/v1/calls` with `target` taken strictly from `operation.tool.target` and never from model arguments. An approved tool may delegate to an authorized non-tool operation via nested `plugin.invoke` on the Controller or its thread's own server within the shared remaining deadline; targeting another server fails with `invalid_input` (`target_conflict`).

Launch and manage the local stdio adapter beside Codex without placing credentials in process arguments or model inputs:

```sh
# 1. Store the adapter registration token (`kadapter_`) in the keychain via stdin or `--token-file`:
printf '%s\n' "$KIROSHI_ADAPTER_TOKEN" | \
  node packages/service/bin/kiroshi-service.mjs mcp-adapter store-registration \
  --mcp-adapter-adapter-id "<adapter-id>" \
  --mcp-adapter-keychain ~/.kiroshi/codex-keychain.json

# 2. Start the adapter for a thread; when no cached session exists, `--request-tools` initiates user approval and waits to claim `kthread_`:
T3CODE_THREAD_ID="thread-123" \
  node packages/service/bin/kiroshi-service.mjs mcp-adapter \
  --mcp-adapter-controller http://127.0.0.1:3780 \
  --mcp-adapter-adapter-id "<adapter-id>" \
  --mcp-adapter-keychain ~/.kiroshi/codex-keychain.json \
  --request-tools '[{"pluginId":"example.codex","tool":"inspect-thread"}]' \
  --mcp-adapter-ttl 15m

# 3. Rotate a still-valid thread session without extending its approved end time:
T3CODE_THREAD_ID="thread-123" \
  node packages/service/bin/kiroshi-service.mjs mcp-adapter \
  --mcp-adapter-controller http://127.0.0.1:3780 \
  --mcp-adapter-adapter-id "<adapter-id>" \
  --mcp-adapter-keychain ~/.kiroshi/codex-keychain.json \
  --renew --renew-only
```

## Controller-owned background jobs

Background jobs let authorized plugin operations continue independently of Desktop windows. Scheduling belongs strictly to the Kiroshi Controller; Kiroshi Agents hold no schedules and receive only dispatched invocations.

### Manifest declarations, scopes and targets

Plugins optionally declare jobs under `kiroshi.backend.jobs` in `package.json`, naming a `name`, a qualified `operation` declared by the plugin, a `schedule: { intervalMs }`, a `scope` (`shared` or `user`), a `target` (`controller`, `server` or `assigned-agents`), and an optional default `input`.

- **`scope: "shared"`:** One installation-wide instance, enabled or disabled only by a service owner (`403 denied not_owner` for other users) and running under that owner's authority.
- **`scope: "user"`:** One instance per signed-in user who enables it (`POST /api/jobs`), running strictly under that user's authority and isolated from other users.
- **`target: "controller"`:** Runs on the Controller (`targetKey: "controller"`).
- **`target: "server"`:** Agent-specific job naming one `environmentId` at enablement (`targetKey: <environmentId>`, preserved across Agent replacement). Runs only on that server's approved Agent, is never redirected elsewhere, and records `unavailable` while that Agent or its server is unavailable or `not_assigned` when the last binding is removed.
- **`target: "assigned-agents"`:** Agent-specific job whose as-of target set is every unique server `environmentId` whose approved Agent has the plugin assigned at the occurrence's due time (deduplicating overlapping direct and tag bindings so no occurrence runs twice) and whose server the job's user paired through that Agent.

### Lifecycle, durable history and crash recovery

Job state persists atomically in `<state>/controller/jobs.json` (mode 600), retaining timestamped instance, assignment and pairing history back to the earliest uncommitted due time (`nextDueAt`). Timely ticks, delayed ticks and startup recovery all compute each occurrence's target set as of its exact due time from that history.

1. **Atomic occurrence commit:** Before dispatching any target for a due time, the Controller writes every target's `pending` record and advances `nextDueAt` in one atomic save.
2. **Pre-dispatch check and mark-before-send:** Immediately before dispatching a `pending` record, the Controller checks live use conditions (user enablement, grants, pairing, trust, placement and readiness). A target whose pairing or grant ended after the due time ends `denied` without running; an unready or unbound target ends `unavailable` without running. Otherwise the Controller marks the record `dispatching` and saves atomically before sending it once through the unified dispatcher, transitioning to `running` on acceptance and to `completed`, `failed`, `interrupted` or `unavailable` on settlement.
3. **Immediate revocation isolation:** Disabling a plugin or revoking a user's grant or pairing interrupts their running jobs immediately across Controller and Agent targets (`interrupted` with `access_revoked`), discards late output and denies future ticks for that user while other users' jobs keep running uninterrupted.
4. **Startup recovery:** Before dispatching any new work on restart, the Controller settles every open record (`pending` becomes `missed` with `controller_restart`; `dispatching` and `running` become `interrupted` with `controller_restart`), writes `missed` records for due times that passed while stopped using the retained as-of history, and attaches Controller and Agent worker journal or termination reports to settled records without altering their outcomes or replaying possible effects.

### Job API routes

| Request | Needs | Answer |
| --- | --- | --- |
| `GET /api/jobs` | user session | Job instances visible to the caller (all for owners, own otherwise) |
| `POST /api/jobs` | user session (`shared` needs owner) | Enables `{ pluginId, job, environmentId?, input?, intervalMs?, startAt? }` |
| `DELETE /api/jobs/<instanceId>` | owning user or owner | Disables the job instance and aborts in-flight invocations |
| `GET /api/v1/jobs/<instanceId>/records` | user session, `Kiroshi-Api-Version: 1.0` | Contract `JobHistory` (`{ records }`), enforced by `mayReadJob` |
