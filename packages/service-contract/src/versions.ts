// Contract versions and the rule that decides whether an implementation accepts a declared
// version. The API and the Agent protocol are versioned separately; both are `MAJOR.MINOR`.
import { API_VERSION_PATTERN } from "./schema.generated.ts";

/** The API version this contract defines. Callers send it in `Kiroshi-Api-Version` and in the event WebSocket's hello. */
export const API_VERSION = "1.0";
/** The Agent protocol version this contract defines. */
export const AGENT_PROTOCOL_VERSION = "1.0";
/** The backend contract version this contract's host operations implement. */
export const BACKEND_CONTRACT_VERSION = "1.0";

/** The header that carries a caller's API version on every HTTP request. */
export const API_VERSION_HEADER = "Kiroshi-Api-Version";

function parse(version: string): readonly [major: number, minor: number] | undefined {
  if (!API_VERSION_PATTERN.test(version)) return undefined;
  const [major, minor] = version.split(".").map(Number);
  return major === undefined || minor === undefined ? undefined : [major, minor];
}

/**
 * Whether an implementation of `implemented` accepts a peer that declares `declared`: the same
 * major version and a minor version no later than its own. A minor version only adds optional
 * members, messages and reasons a peer may ignore, so an earlier peer still works.
 */
export function acceptsVersion(implemented: string, declared: string): boolean {
  const mine = parse(implemented);
  const theirs = parse(declared);
  return mine !== undefined && theirs !== undefined && mine[0] === theirs[0] && theirs[1] <= mine[1];
}
