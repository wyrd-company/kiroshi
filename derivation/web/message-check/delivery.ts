// Which turn a message goes to. A message that waited, for a check or for the person, can find another turn
// on its thread than when the person sent it, and never joins that one. The technical design `frontend-extension-runtime` lists every way a
// message leaves the composer, for an upgrade of T3 Code to be checked against.
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { environmentThreadDetails } from "../../state/threads";
import type { MessageDelivery, ThreadRef } from "../frontend-extensions/index.ts";
import { getKiroshiRegistry } from "../host/registry-store.ts";

/** Whether there is a plugin to ask. Without one, the stock send stays as it is. */
export const messagesAreChecked = (): boolean => getKiroshiRegistry().contributions("message-check").length > 0;

/** As T3 Code's server counts them when it decides what a message joins. */
const OWNS_THE_THREAD: ReadonlySet<string> = new Set(["preparing", "starting", "running", "waiting"]);

export const activeTurnOf = (thread: { readonly runs: readonly Pick<OrchestrationV2Run, "id" | "status">[] } | null): string | null =>
  thread?.runs.findLast(({ status }) => OWNS_THE_THREAD.has(status))?.id ?? null;

/** The turn in progress on a thread at this moment, also for a thread that is not on screen. */
export function turnInProgress({ environmentId, threadId }: ThreadRef): string | null {
  const ref = scopeThreadRef(EnvironmentId.make(environmentId), ThreadId.make(threadId));
  const thread = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection;
  if (thread) return activeTurnOf(thread);
  const shell = readThreadShell(ref);
  const latest = shell?.latestRun;
  return shell?.runtime?.activeRunId ?? (latest && OWNS_THE_THREAD.has(latest.status) ? latest.runId : null);
}

/**
 * Where a message goes when its thread has the turn `now`, and `sentTo` was in progress when the person sent
 * it. Only that turn takes it in. Behind another one it waits for a turn of its own.
 */
export function deliveryOf(mode: ComposerDispatchMode, sentTo: string | null, now: string | null): MessageDelivery {
  if (now === null) return "new-turn";
  return now === sentTo && (mode === "auto" || mode === "steer") ? "running-turn" : "queue";
}

/**
 * How a message that waited is sent. T3 Code's server puts it behind any turn that it finds, and starts it at
 * once when it finds none, where the `auto` of a stock send could join a turn that began a moment ago.
 */
export const AFTER_WAITING = "queue" satisfies ComposerDispatchMode;

export type ModeOnceWritten = <Mode>(mode: Mode) => Mode | typeof AFTER_WAITING;

/** Keeps the turn a message was sent to while it is still being dictated. Returns how it goes once it is written. */
export function whileDictating(thread: ThreadRef | null): ModeOnceWritten {
  const before = thread && turnInProgress(thread);
  return (mode) => (thread && messagesAreChecked() && turnInProgress(thread) !== before ? AFTER_WAITING : mode);
}

let commentMode: ModeOnceWritten | undefined;
/**
 * Sends the message with a comment on a quoted answer. The comment's editor and the composer are far apart and
 * have nothing between them to carry the turn that the person sent it to.
 */
export function sendComment<Result>(mode: ModeOnceWritten | undefined, send: () => Result): Result {
  commentMode = mode;
  try {
    return send();
  } finally {
    commentMode = undefined;
  }
}
export const modeOfComment: ModeOnceWritten = (mode) => commentMode?.(mode) ?? mode;
