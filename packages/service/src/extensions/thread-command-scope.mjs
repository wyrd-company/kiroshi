// Confines a plugin's `thread.command` to the thread it was invoked in.
//
// T3 Code acts on one thread per command, and which field names that thread depends on the command:
// most use `threadId`, the delegated-task bookkeeping commands use `parentThreadId`, and a fork or
// merge-back uses `targetThreadId`. Commands can also name other threads and environments inside their
// payload, such as a thread attached as message context. This module holds the audit of every command
// in the pinned `@wyrd-company/t3code-lib` command schema (`OrchestrationV2Command`) and builds the
// payload Kiroshi sends, so the thread T3 Code acts on is always the verified invocation thread and no
// field names another thread or environment. A command whose purpose is another thread is refused.

import { randomUUID } from "node:crypto";

const CREATES_THREAD = "creates another thread";

/**
 * Every command type in the pinned T3 Code command schema. A string value names the field T3 Code uses
 * to choose the thread it acts on, which Kiroshi sets to the verified thread. A `refused` value says why
 * the command cannot be confined to one thread. A type missing here is refused as unknown.
 */
export const THREAD_COMMAND_SCOPES = Object.freeze({
  "thread.stop": "threadId",
  "thread.create": { refused: CREATES_THREAD },
  "thread.archive": "threadId",
  "thread.unarchive": "threadId",
  "thread.delete": "threadId",
  "thread.settle": "threadId",
  "thread.auto-settle": "threadId",
  "thread.unsettle": "threadId",
  "thread.snooze": "threadId",
  "thread.unsnooze": "threadId",
  "thread.auto-settle.set": "threadId",
  "thread.pin": "threadId",
  "thread.unpin": "threadId",
  "thread.pin.reorder": "threadId",
  "thread.active.reorder": "threadId",
  "thread.tag.set": "threadId",
  "thread.group.set": "threadId",
  "thread.tool-overrides.set": "threadId",
  "thread.visit": "threadId",
  "thread.mark-unread": "threadId",
  "thread.guest-share.close": "threadId",
  "thread.guest-message.dismiss": "threadId",
  "thread.metadata.update": "threadId",
  "thread.title.regeneration.complete": "threadId",
  "thread.runtime-mode.set": "threadId",
  "thread.interaction-mode.set": "threadId",
  "thread.model-selection.set": "threadId",
  "provider.switch": "threadId",
  "provider-session.detach": "threadId",
  "thread.pull-request.link": "threadId",
  "thread.pull-request.unlink": "threadId",
  "thread.pull-request-link.sync": "threadId",
  "thread.pull-request.watch": "threadId",
  "thread.pull-request.sync": "threadId",
  "thread.issue.link": "threadId",
  "thread.issue.unlink": "threadId",
  "message.dispatch": "threadId",
  "prepared-run.release": "threadId",
  "notification.delivery.accept": "threadId",
  "prepared-run.progress": "threadId",
  "prepared-run.fail": "threadId",
  "prepared-run.retry": "threadId",
  "subagent.stop": "threadId",
  "run.interrupt": "threadId",
  "queued-message.promote-to-steer": "threadId",
  "queue.resume": "threadId",
  "queued-run.start": "threadId",
  "queued-run.reorder": "threadId",
  "queued-run.cancel": "threadId",
  "queued-run.edit": "threadId",
  "runtime-request.respond": "threadId",
  "thread.user-input.dismiss": "threadId",
  "checkpoint.rollback": "threadId",
  "thread.fork": { refused: "creates another thread from a source thread" },
  "thread.merge_back": { refused: "acts on another thread than its source" },
  "delegated_task.request": { refused: CREATES_THREAD },
  "delegated_task.wake-policy": "parentThreadId",
  "delegated_task.completion-delivery.acknowledge": "parentThreadId",
  "delegated_task.completion-delivery.dispose": "parentThreadId",
  "thread.created.record": { refused: "records another thread" },
});

const isThreadKey = (key) => key === "threadId" || key.endsWith("ThreadId");

/** The path and value of the first field in `value` that names another thread or environment, or null. */
function foreignReference(value, scope, path) {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = foreignReference(value[index], scope, `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  for (const [key, inner] of Object.entries(value)) {
    const at = path ? `${path}.${key}` : key;
    if (isThreadKey(key) && inner !== scope.threadId) return { at, kind: "thread" };
    if (key === "environmentId" && inner !== scope.environmentId) return { at, kind: "server" };
    const found = foreignReference(inner, scope, at);
    if (found) return found;
  }
  return null;
}

/**
 * Builds the `orchestration.dispatchCommand` payload for a plugin's `thread.command` in the verified
 * thread `scope` (`{ environmentId, threadId }`). Resolves to `{ ok: true, payload }`, or to
 * `{ ok: false, reason, message }` with a contract `invalid_input` reason when the command is not one
 * Kiroshi can confine to that thread.
 */
export function scopeThreadCommand(scope, command, args) {
  if (typeof command !== "string" || command.trim().length === 0) {
    return { ok: false, reason: "malformed_request", message: "Provide a non-empty thread command name." };
  }
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
    return { ok: false, reason: "malformed_request", message: "Thread command args must be a JSON object when provided." };
  }
  const rule = Object.hasOwn(THREAD_COMMAND_SCOPES, command) ? THREAD_COMMAND_SCOPES[command] : undefined;
  if (rule === undefined) {
    return { ok: false, reason: "malformed_request", message: `\`${command}\` is not a T3 Code command Kiroshi knows the thread of, so it cannot confine it to this thread.` };
  }
  if (typeof rule !== "string") {
    return { ok: false, reason: "target_conflict", message: `\`${command}\` ${rule.refused}, and a plugin can only command the thread it runs in.` };
  }
  const extra = args ?? {};
  const foreign = foreignReference(extra, scope, "");
  if (foreign) {
    return { ok: false, reason: "target_conflict", message: `\`${command}\` names another ${foreign.kind} at \`${foreign.at}\`, and a plugin can only command the thread it runs in.` };
  }
  return {
    ok: true,
    payload: {
      ...extra,
      type: command,
      commandId: typeof extra.commandId === "string" && extra.commandId.trim().length > 0 ? extra.commandId : randomUUID(),
      [rule]: scope.threadId,
    },
  };
}
