# Controller-owned background jobs

Background jobs let authorized plugin operations continue independently of Desktop windows. Scheduling belongs strictly to the Kiroshi Controller; Kiroshi Agents hold no schedules and receive only dispatched invocations.

## Manifest declarations, scopes and targets

Plugins optionally declare jobs under `kiroshi.backend.jobs` in `package.json`, naming a `name`, a qualified `operation` declared by the plugin, a `schedule: { intervalMs }`, a `scope` (`shared` or `user`), a `target` (`controller`, `server` or `assigned-agents`), and an optional default `input`.

- **`scope: "shared"`:** One installation-wide instance, enabled or disabled only by a service owner (`403 denied not_owner` for other users) and running under that owner's authority.
- **`scope: "user"`:** One instance per signed-in user who enables it (`POST /api/jobs`), running strictly under that user's authority and isolated from other users.
- **`target: "controller"`:** Runs on the Controller (`targetKey: "controller"`).
- **`target: "server"`:** Agent-specific job naming one `environmentId` at enablement (`targetKey: <environmentId>`, preserved across Agent replacement). Runs only on that server's approved Agent, is never redirected elsewhere, and records `unavailable` while that Agent or its server is unavailable or `not_assigned` when the last binding is removed.
- **`target: "assigned-agents"`:** Agent-specific job whose as-of target set is every unique server `environmentId` whose approved Agent has the plugin assigned at the occurrence's due time (deduplicating overlapping direct and tag bindings so no occurrence runs twice) and whose server the job's user paired through that Agent.

## Lifecycle, durable history and crash recovery

Job state persists atomically in `<state>/controller/jobs.json` (mode 600), retaining timestamped instance, assignment and pairing history back to the earliest uncommitted due time (`nextDueAt`). Timely ticks, delayed ticks and startup recovery all compute each occurrence's target set as of its exact due time from that history.

1. **Atomic occurrence commit:** Before dispatching any target for a due time, the Controller writes every target's `pending` record and advances `nextDueAt` in one atomic save.
2. **Pre-dispatch check and mark-before-send:** Immediately before dispatching a `pending` record, the Controller checks live use conditions (user enablement, pairing, trust, placement and readiness). A target whose pairing ended after the due time ends `denied` without running; an unready or unbound target ends `unavailable` without running. Otherwise the Controller marks the record `dispatching` and saves atomically before sending it once through the unified dispatcher, transitioning to `running` on acceptance and to `completed`, `failed`, `interrupted` or `unavailable` on settlement.
3. **Immediate revocation isolation:** Disabling a plugin or revoking a user's pairing interrupts their running jobs immediately across Controller and Agent targets (`interrupted` with `access_revoked`), discards late output and denies future ticks for that user while other users' jobs keep running uninterrupted.
4. **Startup recovery:** Before dispatching any new work on restart, the Controller settles every open record (`pending` becomes `missed` with `controller_restart`; `dispatching` and `running` become `interrupted` with `controller_restart`), writes `missed` records for due times that passed while stopped using the retained as-of history, and attaches Controller and Agent worker journal or termination reports to settled records without altering their outcomes or replaying possible effects.

## Job API routes

| Request | Needs | Answer |
| --- | --- | --- |
| `GET /api/jobs` | user session | Job instances visible to the caller (all for owners, own otherwise) |
| `POST /api/jobs` | user session (`shared` needs owner) | Enables `{ pluginId, job, environmentId?, input?, intervalMs?, startAt? }` |
| `DELETE /api/jobs/<instanceId>` | owning user or owner | Disables the job instance and aborts in-flight invocations |
| `GET /api/v1/jobs/<instanceId>/records` | user session, `Kiroshi-Api-Version: 1.0` | Contract `JobHistory` (`{ records }`), enforced by `mayReadJob` |
