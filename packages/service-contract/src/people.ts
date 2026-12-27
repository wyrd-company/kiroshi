// Signing a person out everywhere, which only a service owner does: every Kiroshi session and
// thread session of that person ends at once, and nobody else's.
import { denyUnlessOwner, refusal } from "./changes.ts";
import type { ChangeActor } from "./changes.ts";
import type { ApiError, Identifier, SignedOutPerson } from "./schema.generated.ts";

/** A Kiroshi session or thread session that has not ended. */
export interface LiveSession {
  readonly userId: Identifier;
  readonly sessionId: Identifier;
}

export type SignOutOutcome =
  | { readonly outcome: "signed_out"; readonly result: SignedOutPerson; readonly sessions: readonly LiveSession[] }
  | { readonly outcome: "error"; readonly error: ApiError };

/** Ends every session of a person who has an account. */
export function signOutPerson(owners: readonly Identifier[], accounts: readonly Identifier[], sessions: readonly LiveSession[], actor: ChangeActor, userId: Identifier): SignOutOutcome {
  const denied = denyUnlessOwner(owners, actor);
  if (denied !== undefined) return { outcome: "error", error: denied };
  if (!accounts.includes(userId)) return { outcome: "error", error: refusal("unknown_user", [userId], "Nobody has this account.") };
  const kept = sessions.filter((session) => session.userId !== userId);
  return { outcome: "signed_out", result: { userId, ended: sessions.length - kept.length }, sessions: kept };
}
