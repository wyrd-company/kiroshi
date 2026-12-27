// Finishing a sign-in: what the Controller answers a client that presents an attempt. The secret
// is checked first, and an unknown attempt and a wrong secret are answered alike, so nobody
// without the secret learns that an attempt exists or uses up its tries. A session is created only
// for the attempt's own return value or typed code, once.
import type { ApiError, SignInResult } from "./schema.generated.ts";

/** How long an attempt lives from its start. */
export const SIGN_IN_ATTEMPT_MS = 5 * 60_000;
/** How long an attempt's return value and typed code live from the provider's answer, never past the attempt itself. */
export const SIGN_IN_VALUE_MS = 2 * 60_000;
/** The wrong value that ends an attempt. */
export const SIGN_IN_TRIES = 5;

/** An attempt as the Controller keeps it in memory. Times are in milliseconds. */
export interface SignInAttempt {
  readonly startedAt: number;
  /** When the provider's answer was verified and the one-time values were made. */
  readonly returnedAt?: number;
  /** Why the provider signed nobody in. */
  readonly failure?: "cancelled" | "provider_refused";
  readonly wrongValues: number;
}

/** What a request proved against the digests the Controller keeps. */
export interface SignInProof {
  readonly secret: boolean;
  /** Whether the value is this attempt's: false too when it has none yet. Absent when the request carries none. */
  readonly value?: boolean;
}

export type SignInStep =
  /** Create the session, forget the attempt and answer `signed_in`. */
  | { readonly outcome: "signed_in" }
  /** Answer, and keep the attempt as given, or forget it when there is none. */
  | { readonly outcome: "answer"; readonly result: Exclude<SignInResult, { readonly status: "signed_in" }>; readonly attempt?: SignInAttempt }
  | { readonly outcome: "error"; readonly error: ApiError };

/** Decides a request to finish a sign-in. */
export function finishSignIn(attempt: SignInAttempt | undefined, proof: SignInProof, now: number): SignInStep {
  if (attempt === undefined || !proof.secret) return { outcome: "error", error: { code: "unauthenticated", message: "No sign-in is waiting here. Start again.", reason: "invalid" } };
  if (attempt.failure !== undefined) return { outcome: "answer", result: { status: "failed", reason: attempt.failure } };
  const ends = Math.min(attempt.startedAt + SIGN_IN_ATTEMPT_MS, attempt.returnedAt === undefined ? Infinity : attempt.returnedAt + SIGN_IN_VALUE_MS);
  if (now >= ends) return { outcome: "answer", result: { status: "failed", reason: "expired" } };
  if (proof.value === undefined) return { outcome: "answer", result: { status: "pending", expiresAt: new Date(ends).toISOString() }, attempt };
  if (proof.value) return { outcome: "signed_in" };
  const wrongValues = attempt.wrongValues + 1;
  const triesLeft = SIGN_IN_TRIES - wrongValues;
  return { outcome: "answer", result: { status: "wrong_value", triesLeft }, ...(triesLeft > 0 && { attempt: { ...attempt, wrongValues } }) };
}
