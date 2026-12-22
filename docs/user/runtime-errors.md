---
title: Runtime error reference
product: kiroshi
order: 12
---

# Runtime error reference

Every error returned across Kiroshi's Controller and Agent runtime boundary conforms to `ApiError` in [service-contract.api.schema.v1.json](schemas/service-contract.api.schema.v1.json). Raw JavaScript exception messages, stack traces, host filesystem paths, WebAssembly trap details, and credentials are always withheld from callers.

## Error codes and HTTP statuses

| Code | HTTP status | Produced when |
| --- | --- | --- |
| `invalid_input` | `400` | Malformed request, missing or conflicting target, input JSON Schema violation, oversized message, invalid module path, or reused `callId` within the 15-minute retention window (`duplicate_call`) |
| `unsupported_version` | `400` | Unsupported API, operation major, or Agent protocol version |
| `unauthenticated` | `401` | Missing, invalid, expired, or revoked credential, or disallowed page origin |
| `denied` | `403` | Caller lacks permission (`plugin_disabled`, `grant_missing`, `no_pairing`, `thread_context_required`, `tool_not_approved`, `not_owner`, `outside_session_scope`) |
| `unknown_operation` | `404` | No installed plugin publishes the requested operation (or the operation is not registered as an MCP tool) |
| `refused` | `409` | An owner change would break an active target or leave a dangling reference (`plugin_in_policy`, `incompatible_upgrade`) |
| `cancelled` | `409` | Caller cancelled before submission, while queued, while executing, or while waiting on a host operation |
| `unavailable` | `503` | Target cannot run the operation now (`not_assigned`, `incompatible`, `exposure_unconfirmed`, `no_agent`, `agent_pending`, `agent_disconnected`, `agent_revoked`, `server_unavailable`, `server_unconfirmed`, `server_changed`, `reconciling`) |
| `interrupted` | `502` | Running or queued invocation stopped due to lost authority or target (`access_revoked`, `withdrawn`, `agent_revoked`, `server_lost`, `connection_lost`, `controller_restart`) |
| `backend_failed` | `502` | JavaScript threw, WebAssembly trapped, worker exceeded memory/RSS ceiling, worker exited unexpectedly, or invocation exceeded `maxHostOperations` |
| `invalid_reply` | `502` | Backend returned a Promise/thenable, invalid step tuple, non-JSON data, oversized payload, out-of-bounds Wasm pointer, invalid UTF-8, unqualified error code, or result failing its JSON Schema |
| `timeout` | `504` | Authoritative Controller deadline expired or wait queue reached saturation |
| `<pluginId>/<code>` | `422` | Caller-safe domain error returned by the plugin via step tag `2` |

## External effects and crash recovery

Stopping a worker on `cancelled`, `timeout`, or `interrupted` kills the worker process immediately (`SIGKILL`), aborts pending host operations where possible, and discards late replies without rolling back completed external effects. Each result carries an `effects` list recording every started host operation as `completed`, `failed`, or `unconfirmed`.

After an abrupt Controller or Agent crash, startup recovery inspects `worker-journal.json` before accepting new work, kills any surviving worker whose `(pid, startTime)` matches an open journal entry, and records `not_loaded`, `terminated_at_restart`, or `ended_before_restart` without replaying possible side effects.

## Default worker limits

| Limit | Default | Scope |
| --- | --- | --- |
| `maxMemoryBytes` | `67108864` (64 MiB) | Per-invocation V8 old space and declared WebAssembly 32-bit linear memory maximum |
| `maxRssBytes` | `268435456` (256 MiB) | Per-worker Linux RSS ceiling |
| `maxMessageBytes` | `262144` (256 KiB) | Maximum serialized UTF-8 JSON payload per invocation, host reply, or step |
| `maxModuleBytes` | `16777216` (16 MiB) | Maximum WebAssembly binary size |
| `maxHostOperations` | `64` | Maximum host-operation round-trips per invocation |
| `defaultDeadlineMs` | `30000` (30 s) | Default authoritative Controller deadline (capped at `3600000` ms) |
| `startupTimeoutMs` | `5000` (5 s) | Maximum time for worker bootstrap to arm its watchdog |
| `maxConcurrentPerUser` / `PerPlugin` / `Total` | `4` / `4` / `16` | Active worker concurrency limits per host |
| `maxQueuedPerUser` / `PerPlugin` / `Total` | `32` / `32` / `128` | Wait-queue ceilings per host |
