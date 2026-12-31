// Exhaustive single-invocation ordering tests for `checkTranscript`.
// Checks every ordering of the relevant messages for a single invocation (dispatch answer,
// result, cancellation, termination, withdrawal assignment, revocation, and server-loss
// heartbeat) against an expected outcome table derived independently from the specification
// in docs/specifications/service-contract.yml.
import assert from "node:assert/strict";
import { test } from "node:test";

import { AGENT_PROTOCOL_VERSION, checkTranscript, DELETION_STEPS } from "../src/index.ts";
import type { AgentMessage, AssignedPlugin, ControllerMessage, Frame } from "../src/index.ts";
import { runtime } from "../conformance/world.ts";

const a = (message: AgentMessage): Frame => ({ from: "agent", message });
const c = (message: ControllerMessage): Frame => ({ from: "controller", message });

const integrity = `sha512-${"P".repeat(86)}==`;
const probe: AssignedPlugin = {
  pluginId: "example.probe",
  version: "1.0.0",
  runtime: "wasm",
  reachConfirmed: true,
  toolSettings: {},
  packages: [{ name: "example-probe", version: "1.0.0", integrity }],
};
const confirmed = { state: "confirmed", environmentId: "env-a" } as const;
const deletedPair = { pairingId: "pair-ana-a", sessionId: "session-a", steps: [...DELETION_STEPS] };

const BASE_PREFIX: readonly Frame[] = [
  a({ type: "hello", protocol: AGENT_PROTOCOL_VERSION }),
  c({ type: "welcome", protocol: AGENT_PROTOCOL_VERSION, challenge: "Y2hhbGxlbmdlLWE" }),
  a({ type: "authenticate", agentId: "agent-a", signature: "c2lnbmF0dXJlLWE", challenge: "Y2hhbGxlbmdlLWM" }),
  c({ type: "authenticated", signature: "c2lnbmF0dXJlLWM" }),
  a({
    type: "report",
    runtime: runtime("linux", "x64"),
    reach: ["agent"],
    server: confirmed,
    installed: [{ pluginId: "example.probe", version: "1.0.0" }],
    journal: [],
    terminated: [],
    deletions: [],
  }),
  c({
    type: "reconcile",
    revision: 8,
    agentId: "agent-a",
    environmentId: "env-a",
    assignment: [probe],
    pairings: [{ pairingId: "pair-ana-a", userId: "ana" }],
    endPairings: [],
    acknowledged: { journal: [], terminated: [], deletions: [] },
  }),
  a({ type: "reconciled", revision: 8, active: [{ pluginId: "example.probe", version: "1.0.0" }], server: confirmed, deletions: [] }),
  a({ type: "heartbeat", seq: 1, server: confirmed }),
  c({ type: "heartbeat", seq: 1 }),
  c({
    type: "dispatch",
    invocationId: "inv-ord",
    agentId: "agent-a",
    environmentId: "env-a",
    revision: 8,
    plugin: { pluginId: "example.probe", version: "1.0.0" },
    operation: "example.probe/v1/inspect",
    input: {},
    caller: { owner: "thread", origin: "person", userId: "ana" },
    thread: { environmentId: "env-a", threadId: "thread-1" },
    deadlineAt: "2026-12-16T12:00:30Z",
  }),
];

type EventKind =
  | "accept"
  | "refuse_server"
  | "result"
  | "cancel_caller"
  | "cancel_withdrawn"
  | "cancel_withdrawn_2"
  | "term_worker"
  | "term_ended"
  | "withdraw"
  | "revoke"
  | "server_loss";

function eventToFrame(kind: EventKind): Frame {
  switch (kind) {
    case "accept":
      return a({ type: "dispatch_accepted", invocationId: "inv-ord" });
    case "refuse_server":
      return a({ type: "dispatch_refused", invocationId: "inv-ord", reason: "server_not_confirmed" });
    case "result":
      return a({ type: "result", invocationId: "inv-ord", outcome: { result: { ok: true } } });
    case "cancel_caller":
      return c({ type: "cancel", invocationId: "inv-ord", reason: "cancelled" });
    case "cancel_withdrawn":
    case "cancel_withdrawn_2":
      return c({ type: "cancel", invocationId: "inv-ord", reason: "withdrawn" });
    case "term_worker":
      return a({ type: "terminated", invocationId: "inv-ord", progress: "in_worker" });
    case "term_ended":
      return a({ type: "terminated", invocationId: "inv-ord", progress: "ended" });
    case "withdraw":
      return c({ type: "assignment", revision: 9, assignment: [] });
    case "revoke":
      return c({ type: "revoke" });
    case "server_loss":
      return a({ type: "heartbeat", seq: 2, server: { state: "unavailable" } });
  }
}

/**
 * Independently derived specification oracle for a single-invocation event sequence (following
 * BASE_PREFIX where `dispatch` has been sent while the server is confirmed and `example.probe`
 * is active, with `pairing_ended` appended at the end whenever `revoke` appears).
 *
 * Returns `true` iff the sequence satisfies every rule of docs/specifications/service-contract.yml.
 */
function specAllowsSequence(seq: readonly EventKind[]): boolean {
  const pos = (k: EventKind): number => seq.indexOf(k);

  const pAccept = pos("accept");
  const pRefuse = pos("refuse_server");
  const pResult = pos("result");
  const pCancelCaller = pos("cancel_caller");
  const pCancelWithdrawn = pos("cancel_withdrawn");
  const pCancelWithdrawn2 = pos("cancel_withdrawn_2");
  const pTermWorker = pos("term_worker");
  const pTermEnded = pos("term_ended");
  const pWithdraw = pos("withdraw");
  const pRevoke = pos("revoke");
  const pServerLoss = pos("server_loss");

  // 1. Dispatch answer must appear exactly once, and server_not_confirmed refusal is only valid after server_loss.
  if ((pAccept === -1) === (pRefuse === -1)) return false;
  if (pAccept !== -1 && pServerLoss !== -1 && pServerLoss < pAccept) return false;
  if (pRefuse !== -1 && (pServerLoss === -1 || pAccept !== -1 || pRefuse < pServerLoss)) return false;

  // 2. Assignment (withdraw) is forbidden after revoke.
  if (pWithdraw !== -1 && pRevoke !== -1 && pRevoke < pWithdraw) return false;

  // 3. Duplicate cancel or duplicate termination is always forbidden.
  const cancels = [pCancelCaller, pCancelWithdrawn, pCancelWithdrawn2].filter((i) => i !== -1);
  if (cancels.length > 1) return false;
  const pCancel = cancels.length === 1 ? cancels[0]! : -1;
  const cancelIsWithdrawn = pCancelWithdrawn !== -1 || pCancelWithdrawn2 !== -1;

  const terms = [pTermWorker, pTermEnded].filter((i) => i !== -1);
  if (terms.length > 1) return false;
  const pTerm = terms.length === 1 ? terms[0]! : -1;
  const termIsEnded = pTermEnded !== -1;

  // 4. `cancel` is forbidden after `revoke`.
  if (pCancel !== -1 && pRevoke !== -1 && pRevoke < pCancel) return false;

  // 5. `result` requires prior `accept` and must precede `terminated`.
  if (pResult !== -1) {
    if (pAccept === -1 || pResult < pAccept) return false;
    if (pTerm !== -1 && pTerm < pResult) return false;
  }

  // Determine whether `server_loss` hit a running (accepted, not yet ended) invocation.
  const serverLostRunning =
    pServerLoss !== -1 &&
    pAccept !== -1 &&
    pAccept < pServerLoss &&
    (pResult === -1 || pServerLoss < pResult) &&
    (pTerm === -1 || pServerLoss < pTerm);

  // Determine whether `revoke` hit a running or pending-answer invocation.
  const revokedLive =
    pRevoke !== -1 &&
    (pAccept === -1 || pRevoke < pAccept || ((pResult === -1 || pRevoke < pResult) && (pTerm === -1 || pRevoke < pTerm)));

  // Determine whether `withdraw` occurred before a cancel (marking plugin withdrawn).
  const withdrawnBeforeCancel = pWithdraw !== -1 && pCancel !== -1 && pWithdraw < pCancel && pAccept !== -1;
  const withdrawnBeforeAnyCancel = pWithdraw !== -1 && (pAccept === -1 || pAccept !== -1) && (pRefuse === -1 || pWithdraw < pRefuse);

  // 6. Cancel reason rule: `withdrawn` iff `withdraw` preceded `cancel` (and invocation wasn't refused before withdraw).
  if (pCancel !== -1) {
    const pluginWithdrawnAtCancel = pWithdraw !== -1 && pWithdraw < pCancel && (pRefuse === -1 || pWithdraw < pRefuse);
    if (cancelIsWithdrawn !== pluginWithdrawnAtCancel) return false;
    // Cancel after `terminated` is valid ONLY if server loss caused that termination.
    if (pTerm !== -1 && pTerm < pCancel && !serverLostRunning) return false;
  }

  // 7. Termination validity:
  if (pTerm !== -1) {
    // Termination requires a prior dispatch_accepted (same Agent -> Controller direction).
    if (pAccept === -1 || pTerm < pAccept) return false;
    // Must be triggered by a prior cancel, prior revoke (that hit live/pending), or prior server loss while running.
    const hasTriggerBeforeTerm =
      (pCancel !== -1 && pCancel < pTerm) ||
      (revokedLive && pRevoke < pTerm) ||
      (serverLostRunning && pServerLoss < pTerm);
    if (!hasTriggerBeforeTerm) return false;
    // If both `cancel` and `result` preceded `terminated`, progress MUST be `ended`.
    if (pCancel !== -1 && pCancel < pTerm && pResult !== -1 && pResult < pTerm && !termIsEnded) return false;
  }

  // 8. End-of-transcript obligations (complete = true):
  if (pAccept !== -1) {
    // Withdrawal owes a cancel iff withdraw occurred while invocation was still open (not yet resulted, terminated, cancelled, revoked, or server-lost)
    // AND neither cancel, revoke, nor server_loss discharged it.
    const withdrawWhileOpen =
      pWithdraw !== -1 &&
      (pResult === -1 || pWithdraw < pResult) &&
      (pTerm === -1 || pWithdraw < pTerm) &&
      (pCancel === -1 || pWithdraw < pCancel) &&
      (pRevoke === -1 || pWithdraw < pRevoke) &&
      (!serverLostRunning || pWithdraw < pServerLoss);
    const cancelOwedAtEnd = withdrawWhileOpen && pCancel === -1 && pRevoke === -1 && !serverLostRunning;
    if (cancelOwedAtEnd) return false;

    // Agent owes `terminated` iff accepted AND (cancelled || revokedLive || serverLostRunning).
    const termOwed = pCancel !== -1 || revokedLive || serverLostRunning;
    if (termOwed && pTerm === -1) return false;
  }

  void withdrawnBeforeCancel;
  void withdrawnBeforeAnyCancel;
  return true;
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i]!, ...tail]);
  }
  return out;
}

const SCENARIOS: readonly { readonly name: string; readonly events: readonly EventKind[] }[] = [
  { name: "caller cancel + result + terminated(ended)", events: ["accept", "result", "cancel_caller", "term_ended"] },
  { name: "caller cancel + result + terminated(in_worker)", events: ["accept", "result", "cancel_caller", "term_worker"] },
  { name: "withdrawal + cancel(withdrawn) + result + terminated(ended)", events: ["accept", "withdraw", "cancel_withdrawn", "result", "term_ended"] },
  { name: "withdrawal + duplicate cancel(withdrawn) + terminated", events: ["accept", "withdraw", "cancel_withdrawn", "cancel_withdrawn_2", "term_worker"] },
  { name: "withdrawal + revoke + terminated (no cancel)", events: ["accept", "withdraw", "revoke", "term_worker"] },
  { name: "withdrawal + revoke + cancel(withdrawn) + terminated", events: ["accept", "withdraw", "revoke", "cancel_withdrawn", "term_worker"] },
  { name: "withdrawal + server_loss + terminated (no cancel)", events: ["accept", "withdraw", "server_loss", "term_worker"] },
  { name: "withdrawal + server_loss + cancel(withdrawn) + terminated", events: ["accept", "withdraw", "server_loss", "cancel_withdrawn", "term_worker"] },
  { name: "withdrawal + server_loss + cancel(cancelled) + terminated", events: ["accept", "withdraw", "server_loss", "cancel_caller", "term_worker"] },
  { name: "caller cancel + server_loss + terminated", events: ["accept", "server_loss", "cancel_caller", "term_worker"] },
  { name: "refusal + server_loss + cancel(cancelled)", events: ["refuse_server", "server_loss", "cancel_caller"] },
  { name: "refusal + server_loss + revoke", events: ["refuse_server", "server_loss", "revoke"] },
  { name: "refusal + server_loss + cancel + terminated (invalid termination)", events: ["refuse_server", "server_loss", "cancel_caller", "term_worker"] },
  { name: "withdrawal + accept + missing cancel + missing terminated", events: ["accept", "withdraw"] },
  { name: "server_loss + accept + missing terminated", events: ["accept", "server_loss"] },
];

for (const scenario of SCENARIOS) {
  test(`exhaustive single-invocation orderings: ${scenario.name}`, () => {
    const all = permutations(scenario.events);
    let validCount = 0;
    let invalidCount = 0;
    for (const seq of all) {
      const frames: Frame[] = [...BASE_PREFIX, ...seq.map(eventToFrame)];
      if (seq.includes("revoke")) {
        frames.push(a({ type: "pairing_ended", deletion: deletedPair }));
      }
      const violations = checkTranscript(frames, { controllerVersions: [AGENT_PROTOCOL_VERSION], complete: true });
      const actualValid = violations.length === 0;
      const expectedValid = specAllowsSequence(seq);
      if (expectedValid) validCount += 1;
      else invalidCount += 1;
      assert.equal(
        actualValid,
        expectedValid,
        `Mismatch for ordering [${seq.join(" -> ")}]: expected valid=${expectedValid}, got valid=${actualValid} (violations: ${violations.map((v) => `${v.rule}: ${v.detail}`).join("; ")})`,
      );
    }
    assert.ok(validCount + invalidCount === all.length);
  });
}
