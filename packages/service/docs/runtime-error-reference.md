# Kiroshi runtime error reference

This reference documents every stable, caller-safe error returned across the Kiroshi backend runtime boundary on both the Kiroshi Controller and every Kiroshi Agent, along with the HTTP statuses, interruption reasons, journal recovery outcomes and external-effect guarantees defined by the [Kiroshi service contract](../../../docs/specifications/service-contract.yml).

## Caller-safety contract

Every error crosses the runtime boundary as an `ApiError` conforming to `service-contract.api.schema.v1.json`. Each error carries a stable `code` and a sanitized `message` of 1 to 500 Unicode code points without control characters. The runtime boundary always withholds raw JavaScript exception messages, stack traces, host filesystem paths, WebAssembly trap diagnostics and credentials from caller-visible errors.

## Error codes and HTTP statuses

| Code | HTTP status | Produced when |
| --- | --- | --- |
| `invalid_input` | `400` | The request is malformed, misses or conflicts on its target, fails the operation's input JSON Schema, exceeds the input message byte limit, fails package-relative module containment or reuses a `callId` within the 15-minute retention window (`duplicate_call`). |
| `unsupported_version` | `400` | The declared API version (`api`), operation major version (`operation`) or Agent protocol version (`agent_protocol`) is not supported. |
| `unauthenticated` | `401` | The caller credential is missing, invalid, expired or revoked, or the page origin is not allowed. |
| `denied` | `403` | The caller is not allowed to run the operation (`plugin_disabled`, `grant_missing`, `no_pairing`, `thread_context_required`, `tool_not_approved`, `not_owner`, `outside_session_scope`). |
| `unknown_operation` | `404` | No installed plugin publishes the requested operation name. |
| `refused` | `409` | An owner configuration or placement change would break an active target or leave a reference dangling. |
| `cancelled` | `409` | The caller cancelled the invocation before submission, while queued for a concurrency slot, while running in a worker process or while waiting on a host operation. Any crossing or late worker reply is discarded. |
| `unavailable` | `503` | The named target cannot run the operation now (`not_assigned`, `incompatible`, `exposure_unconfirmed`, `no_agent`, `agent_pending`, `agent_disconnected`, `agent_revoked`, `server_unavailable`, `server_unconfirmed`, `server_changed`, `reconciling`). Nothing ran. |
| `interrupted` | `502` | A running or queued invocation stopped because its authority or target was lost. Carries `reason` and `target`. |
| `backend_failed` | `502` | A JavaScript backend threw during loading or execution, a WebAssembly backend trapped during instantiation or execution, a worker process exhausted its V8 old-space or RSS memory limit, a worker process exited unexpectedly or an invocation exceeded `maxHostOperations`. |
| `invalid_reply` | `502` | A backend returned a Promise or thenable, returned a malformed step tuple or unknown tag, returned non-JSON data, exceeded `maxMessageBytes` (including on a host-operation response before resuming either JavaScript or WebAssembly), violated WebAssembly memory bounds or UTF-8 decoding, failed export or single-memory Wasm contract validation, returned an invalid host operation name, returned an unqualified or foreign plugin error code or returned a result that failed the operation's declared result JSON Schema. |
| `timeout` | `504` | The Controller's authoritative deadline expired while waiting for a concurrency slot, waiting for the worker bootstrap to arm, validating/loading the module, running in the worker or waiting on a host operation, or the bounded wait queue reached its saturation ceiling. Any crossing or late worker reply is discarded. |
| `<plugin ID>/<code>` | `422` | A caller-safe error explicitly returned by the plugin via step tag `2`, where the code matches `^[a-z0-9]+(?:[.-][a-z0-9]+)*/[a-z][a-z0-9_]*$`, begins with `<plugin ID>/` for the invoked plugin and has a message of 1 to 500 characters. Any other tag `2` payload is mapped to `invalid_reply`. |

## Invalid input reasons

| Reason | Meaning |
| --- | --- |
| `malformed_request` | Request JSON, backend declaration, module containment path or message byte length violates the contract. |
| `missing_target` | The call request omits `target`. |
| `thread_context_missing` | The call targets `thread-server` without a verified thread context. |
| `target_conflict` | The named target conflicts with the call's thread context or tool target declaration. |
| `input_schema` | The call's `input` failed validation against the operation's declared JSON Schema. |
| `duplicate_call` | The same caller reused `callId` within the 15-minute retention window (`CALL_RETENTION_MS`). |

## Interruption reasons

Every `interrupted` error includes the resolved `target` (`{ "kind": "controller" }` or `{ "kind": "server", "environmentId": "..." }`) and one `reason`:

| Reason | Meaning |
| --- | --- |
| `access_revoked` | Caller access was revoked before a host operation, before `resume` or before result release. |
| `withdrawn` | An assignment revision withdrew the plugin from the target while the invocation was running. |
| `agent_revoked` | The target Kiroshi Agent was revoked. |
| `server_lost` | The target Agent's T3 Code server disconnected or reported a different identity. |
| `connection_lost` | The Controller lost its connection to the target Agent. |
| `controller_restart` | The Kiroshi Controller restarted while the invocation was in flight. |

## Completed external effects and termination progress

Stopping a worker process on `cancelled`, `timeout` or `interrupted` terminates the worker immediately with `SIGKILL`, aborts pending host operations via their `AbortSignal` where possible, discards any late worker replies and never calls `resume` again. Kiroshi does not roll back external effects. Each invocation result carries an `effects` list recording every host operation that started: `completed` when acknowledged before stop (including when a subsequent oversized response fails before `resume`), `failed` when the host operation returned or threw a confirmed failure, or `unconfirmed` when the local wait ended via cancellation, timeout, interruption or an independent `AbortError` before remote acknowledgement arrived (because a remote write may already have completed). When a host operation aborts independently while the invocation is still active, the plugin is resumed with a caller-safe `backend_failed` error rather than `null`, while an explicitly returned `{ "result": null }` remains a valid successful result.

When an Agent or Controller terminates a live worker explicitly, it reports the invocation's contract `TerminationReport` progress (`in_worker`, `waiting_host_operation`, `result_unreported`, or `ended` when already finished).

## Worker journal recovery reports

When a Controller or Agent process exits abruptly (such as `SIGKILL`), the restarted owner runs `recover()` over its own role store's `worker-journal.json` before starting any worker or accepting work. Recovery terminates only live processes whose `(pid, startTime)` match an open journal entry, leaves reused PIDs untouched and persists one `JournalReport` per open entry until acknowledged:

| Journal state before crash | Live matching `(pid, startTime)` at restart | `outcome` | `progress` | Meaning |
| --- | --- | --- | --- | --- |
| `starting` | No or Yes (terminated if still live) | `not_loaded` | `not_started` | Positive evidence that no plugin code was ever sent to the inert bootstrap. |
| `running` | Yes (terminated at restart) | `terminated_at_restart` | `unknown` | Plugin code may have been delivered; the surviving worker was killed on restart and progress died with the owner. |
| `running` | No (or PID reused with another `startTime`) | `ended_before_restart` | `unknown` | Plugin code may have been delivered; the worker had already exited (including after an earlier recovery pass prior to a second crash) and progress stays `unknown`. |

Reports stay persisted across repeated crashes until the Controller applies its own reports atomically or acknowledges an Agent's delivered reports in `reconcile`. Redelivered reports are deduplicated by `entryId` so the first recorded outcome is preserved.

## Default worker limits

| Limit | Default | Scope |
| --- | --- | --- |
| `maxMemoryBytes` | `67108864` (64 MiB) | Per-invocation V8 old space (minimum 16 MiB for Node.js bootstrap) and whole-module WebAssembly declared 32-bit linear memory maximum (exactly one linear memory). |
| `maxRssBytes` | `268435456` (256 MiB) | Per-worker Linux RSS ceiling covering off-heap `Buffer` and `ArrayBuffer` allocations. |
| `maxMessageBytes` | `262144` (256 KiB) | Maximum serialized UTF-8 JSON payload byte length for invocation inputs, host-operation responses before `resume`, step replies and Wasm step buffers in both JavaScript and WebAssembly. |
| `maxModuleBytes` | `16777216` (16 MiB) | Maximum WebAssembly module binary size read from disk. |
| `maxHostOperations` | `64` | Maximum host operation round-trips per invocation. |
| `defaultDeadlineMs` | `30000` (30 s) | Default Controller-authoritative deadline when the caller does not specify a shorter one (both `deadlineMs` and `deadlineAt` are capped identically at `maxDeadlineMs`, up to `3600000` ms, for validation and invocation). |
| `startupTimeoutMs` | `5000` (5 s) | Maximum time a worker bootstrap has to arm its watchdog and report `(pid, startTime)`. |
| `maxConcurrentPerUser` | `4` | Active workers allowed concurrently for one user. A thread, and the team, each count as a user for what runs without a person. |
| `maxConcurrentPerPlugin` | `4` | Active workers allowed concurrently for one plugin. |
| `maxConcurrentTotal` | `16` | Total active workers allowed concurrently on one Controller or Agent host. The [checks of what is left to do](plugin-installation-and-runtimes.md#ask-what-is-left-to-do-on-a-host) are not among them: at most `maxConcurrentPerUser` of those run beside them. |
| `maxQueuedPerUser` | `32` | Maximum queued callers waiting for slots for one user. |
| `maxQueuedPerPlugin` | `32` | Maximum queued callers waiting for slots for one plugin. |
| `maxQueuedTotal` | `128` | Maximum total queued callers waiting for slots on one host. |
