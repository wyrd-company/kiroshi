// Signing in and signing a person out: each request and answer as it crosses the wire, and what
// finishing an attempt answers in each state. Every secret, value and address here is made up.
import type { ApiError, ChangeActor, LiveSession, SignInAttempt, SignInFinish, SignInProof, SignInResult } from "../src/index.ts";

const secret = "q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA";
const returnValue = "ASNFZ4mrze8BI0VniavN7wEjRWeJq83vASNFZ4mrze8";
const ben = { userId: "user-ben", name: "Ben Ortiz", email: "ben@example.com", issuer: "https://id.example.com", subject: "sub-ben", owner: false } as const;
const ana = { ...ben, userId: "user-ana", name: "Ana Lee", email: null, subject: "sub-ana", owner: true } as const;

/** Every sign-in value on the wire, by definition. */
export const signInExamples: readonly (readonly [name: string, definition: string, value: unknown])[] = [
  ["Desktop starts a sign-in", "SignInStart", { client: "desktop" }],
  ["the Controller's page starts a sign-in", "SignInStart", { client: "page" }],
  ["a started sign-in", "SignInStarted", { attemptId: "7f0c2a1e-attempt", secret, authorizationUrl: "https://id.example.com/authorize?state=s", expiresAt: "2026-12-27T12:05:00.000Z" }],
  ["the identity provider cannot be reached", "ErrorResponse", { error: { code: "unavailable", message: "The sign-in service cannot be reached.", reason: "identity_provider_unreachable", target: { kind: "controller" } } }],
  ["too many sign-ins are in progress", "ErrorResponse", { error: { code: "unavailable", message: "Too many sign-ins are in progress. Try again in a minute.", reason: "too_many_sign_ins", target: { kind: "controller" } } }],
  ["a client asks how its attempt stands", "SignInFinish", { secret } satisfies SignInFinish],
  ["a client presents the value the browser brought back", "SignInFinish", { secret, returnValue } satisfies SignInFinish],
  ["a client presents the code a person typed", "SignInFinish", { secret, typedCode: "k7qm 4rxd" } satisfies SignInFinish],
  ["the session is given", "SignInResult", { status: "signed_in", session: "kiroshi_example", expiresAt: "2027-01-26T12:00:00.000Z", user: ben } satisfies SignInResult],
  ["everyone who has an account", "PersonList", { people: [{ user: ana, signedIn: true, lastSeenAt: "2026-12-27T12:00:00Z" }, { user: ben, signedIn: false }] }],
];

/** Requests that no version accepts: more than one value, a value of another form, an unknown client. */
export const malformedSignIn: readonly (readonly [name: string, definition: string, value: unknown])[] = [
  ["a return value and a typed code together", "SignInFinish", { secret, returnValue, typedCode: "K7QM4RXD" }],
  ["no secret", "SignInFinish", { returnValue }],
  ["a return value of another length", "SignInFinish", { secret, returnValue: "short" }],
  ["an unknown client", "SignInStart", { client: "phone" }],
];

export interface FinishCase {
  readonly name: string;
  readonly attempt: SignInAttempt | undefined;
  readonly proof: SignInProof;
  /** Milliseconds after the attempt started. */
  readonly at: number;
  readonly expect: "signed_in" | Exclude<SignInResult, { readonly status: "signed_in" }> | Readonly<Record<string, unknown>>;
  /** How many wrong values the attempt kept afterwards has counted, or `forgotten`. */
  readonly keeps?: number | "forgotten";
}

const minute = 60_000;
const waiting: SignInAttempt = { startedAt: 0, wrongValues: 0 };
const returned: SignInAttempt = { startedAt: 0, returnedAt: minute, wrongValues: 0 };
const unknown = { code: "unauthenticated", reason: "invalid" } satisfies Partial<ApiError>;

export const finishCases: readonly FinishCase[] = [
  { name: "an unknown attempt is refused", attempt: undefined, proof: { secret: false }, at: 0, expect: unknown },
  { name: "a wrong secret is answered like an unknown attempt", attempt: returned, proof: { secret: false }, at: minute, expect: unknown },
  { name: "a wrong secret with the right value signs nobody in and is answered the same", attempt: returned, proof: { secret: false, value: true }, at: minute, expect: unknown },
  { name: "an attempt waits for the browser", attempt: waiting, proof: { secret: true }, at: minute, expect: { status: "pending", expiresAt: "1970-01-01T00:05:00.000Z" }, keeps: 0 },
  { name: "an attempt is pending while its value waits to be used, until the value expires", attempt: returned, proof: { secret: true }, at: 2 * minute, expect: { status: "pending", expiresAt: "1970-01-01T00:03:00.000Z" }, keeps: 0 },
  { name: "the attempt's own value signs the person in", attempt: returned, proof: { secret: true, value: true }, at: 2 * minute, expect: "signed_in" },
  { name: "a value that is not this attempt's counts", attempt: returned, proof: { secret: true, value: false }, at: 2 * minute, expect: { status: "wrong_value", triesLeft: 4 }, keeps: 1 },
  { name: "a value counts before the browser has returned", attempt: waiting, proof: { secret: true, value: false }, at: minute, expect: { status: "wrong_value", triesLeft: 4 }, keeps: 1 },
  { name: "the fifth wrong value ends the attempt", attempt: { ...returned, wrongValues: 4 }, proof: { secret: true, value: false }, at: 2 * minute, expect: { status: "wrong_value", triesLeft: 0 }, keeps: "forgotten" },
  { name: "a value expires two minutes after the browser returned, and the attempt with it", attempt: returned, proof: { secret: true, value: true }, at: 3 * minute, expect: { status: "failed", reason: "expired" }, keeps: "forgotten" },
  { name: "an attempt expires after five minutes, whenever the browser returned", attempt: { ...returned, returnedAt: 4 * minute }, proof: { secret: true, value: true }, at: 5 * minute, expect: { status: "failed", reason: "expired" }, keeps: "forgotten" },
  { name: "a person who cancelled at the provider is told so", attempt: { ...waiting, failure: "cancelled" }, proof: { secret: true }, at: minute, expect: { status: "failed", reason: "cancelled" }, keeps: "forgotten" },
  { name: "a provider that signed nobody in is named", attempt: { ...waiting, failure: "provider_refused" }, proof: { secret: true }, at: minute, expect: { status: "failed", reason: "provider_refused" }, keeps: "forgotten" },
];

/** Ana is a service owner with one session. Ben has a session and a thread session. */
export const signOutState = {
  owners: ["user-ana"],
  accounts: ["user-ana", "user-ben", "user-cam"],
  sessions: [{ userId: "user-ana", sessionId: "s-ana" }, { userId: "user-ben", sessionId: "s-ben" }, { userId: "user-ben", sessionId: "thread-ben" }] satisfies readonly LiveSession[],
} as const;

export interface SignOutCase {
  readonly name: string;
  readonly actor: ChangeActor;
  readonly userId: string;
  /** How many sessions ended, or the error with its message left out. */
  readonly expect: number | Readonly<Record<string, unknown>>;
  /** The sessions that remain. */
  readonly left: readonly string[];
}

const all = ["s-ana", "s-ben", "thread-ben"];
export const signOutCases: readonly SignOutCase[] = [
  { name: "an owner ends every session and thread session of a person, and nobody else's", actor: { userId: "user-ana" }, userId: "user-ben", expect: 2, left: ["s-ana"] },
  { name: "a person without a session can be signed out", actor: { userId: "user-ana" }, userId: "user-cam", expect: 0, left: all },
  { name: "an unknown person is refused", actor: { userId: "user-ana" }, userId: "user-zoe", expect: { code: "refused", reason: "unknown_user", names: ["user-zoe"] }, left: all },
  { name: "a user who is not a service owner signs nobody out", actor: { userId: "user-ben" }, userId: "user-ana", expect: { code: "denied", reason: "not_owner" }, left: all },
  { name: "an owner's thread session signs nobody out", actor: { userId: "user-ana", kind: "thread-session" }, userId: "user-ben", expect: { code: "denied", reason: "outside_session_scope" }, left: all },
];
