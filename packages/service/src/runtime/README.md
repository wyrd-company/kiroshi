# Kiroshi worker runtime boundary

`packages/service/src/runtime/` implements the reusable disposable worker boundary shared by both the Kiroshi Controller and every Kiroshi Agent. It is exported from `@wyrd-company/kiroshi-service/runtime` without activating live plugins on the HTTP API yet so later sibling work can wire configuration, placement and Agent transport directly onto it.

## Modules

| Path | Responsibility |
| --- | --- |
| [`index.mjs`](index.mjs) | Public exports for the runtime boundary. |
| [`worker-host.mjs`](worker-host.mjs) | Reusable `createWorkerHost` for both `controller` and `agent` roles: startup recovery gate, backend validation, bounded disposable invocation, access rechecks, cancellation, interruption, effect tracking and cleanup. |
| [`call-coordinator.mjs`](call-coordinator.mjs) | Per-caller `CallLedger` coordination (`admitCall`, `cancelCall`, `finishCall`) and Controller-authoritative deadlines across local Controller and remote Agent targets. |
| [`worker-bootstrap.mjs`](worker-bootstrap.mjs) | Inert disposable worker child process supporting backend contract `1.0` for JavaScript and WebAssembly over isolated control fd 4. |
| [`watchdog-thread.mjs`](watchdog-thread.mjs) | Dedicated `worker_threads` watchdog monitoring lifeline fd 3 so owner death (`SIGKILL`) terminates unyielding JS and Wasm loops within moments. |
| [`journal.mjs`](journal.mjs) | Durable per-role `worker-journal.json` store (`0700`/`0600`, atomic `fsync` + `rename` + dir `fsync`) integrated with `@wyrd-company/kiroshi-service-contract`. |
| [`wasm.mjs`](wasm.mjs) | Core Wasm binary inspector (zero imports, single 32-bit linear `memory` with bounded maximum, exact `alloc`/`invoke`/`resume` signatures) and copy-before-reentry message adapter. |
| [`failure-log.mjs`](failure-log.mjs) | The `plugin-failed` entry in the log of the machine that ran a backend: what failed, and the last lines of its error output, cut short and limited per plugin. |
| [`limits.mjs`](limits.mjs) | Default limits (`DEFAULT_LIMITS`) and fair `ConcurrencyLimiter` without cross-user or cross-plugin head-of-line blocking. |
| [`framing.mjs`](framing.mjs) | Length-prefixed UTF-8 JSON framing enforcing `maxMessageBytes` on the 4-byte length header before buffering. |
| [`process-identity.mjs`](process-identity.mjs) | OS process start time (`/proc/<pid>/stat`), Linux RSS inspection (`/proc/<pid>/statm`) and identity-verified termination so reused PIDs are never signalled. |
| [`json-schema.mjs`](json-schema.mjs) | Zero-dependency JSON Schema 2020-12 subset validator that fails closed on unsupported keywords. |
| [`errors.mjs`](errors.mjs) | Caller-safe `ApiError` constructors and HTTP status mapping; see the [runtime error reference](../../docs/runtime-error-reference.md). |

## Checks

Run all service tests (including the runtime boundary, crash-recovery, isolation, responsiveness and error-reference drift tests):

```sh
node --test packages/service/test/
```
