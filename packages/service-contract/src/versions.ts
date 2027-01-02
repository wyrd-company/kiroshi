// Contract versions and the rule that decides whether an implementation accepts a declared
// version. The API and the Agent protocol are versioned separately; both are `MAJOR.MINOR`.
import { API_VERSION_PATTERN } from "./schema.generated.ts";

/** The API version this contract defines. Callers send it in `Kiroshi-Api-Version` and in the event WebSocket's hello. */
export const API_VERSION = "1.7";
/** The Agent protocol version this contract defines. */
export const AGENT_PROTOCOL_VERSION = "1.7";
/** The backend contract version this contract's host operations implement. */
export const BACKEND_CONTRACT_VERSION = "1.6";

/** The header that carries a caller's API version on every HTTP request. */
export const API_VERSION_HEADER = "Kiroshi-Api-Version";

function parse(version: string): readonly [major: number, minor: number] | undefined {
  if (!API_VERSION_PATTERN.test(version)) return undefined;
  const [major, minor] = version.split(".").map(Number);
  return major === undefined || minor === undefined ? undefined : [major, minor];
}

/**
 * Whether an implementation of `implemented` accepts a caller that declares `declared`: the same
 * major version and a minor version no later than its own. An implementation of a later minor
 * version also speaks every earlier one, so it answers the caller in the declared version and
 * sends nothing that version does not define; nothing relies on a peer ignoring what it does not know.
 */
export function acceptsVersion(implemented: string, declared: string): boolean {
  const mine = parse(implemented);
  const theirs = parse(declared);
  return mine !== undefined && theirs !== undefined && mine[0] === theirs[0] && theirs[1] <= mine[1];
}

/** Whether `declared` is at least `required` (a higher major version, or the same major with minor >= required). */
export function atLeastVersion(declared: string, required: string): boolean {
  const theirs = parse(declared);
  const min = parse(required);
  return theirs !== undefined && min !== undefined && (theirs[0] > min[0] || (theirs[0] === min[0] && theirs[1] >= min[1]));
}

/** Whether `declared` is a newer contract version than `implemented` (higher major, or same major and higher minor). */
export function isNewerContractVersion(implemented: string, declared: string): boolean {
  const mine = parse(implemented);
  const theirs = parse(declared);
  return mine !== undefined && theirs !== undefined && (theirs[0] > mine[0] || (theirs[0] === mine[0] && theirs[1] > mine[1]));
}

/**
 * The version two peers speak on one connection: the earlier of the offered version and the
 * implementation's own of the same major version, or undefined when no version shares the
 * offered major version. A peer of a later minor version also speaks every earlier one, so both
 * sides validate strictly against the version they settled on and send nothing it does not define.
 */
export function negotiateVersion(supported: readonly string[], offered: string): string | undefined {
  const theirs = parse(offered);
  if (theirs === undefined) return undefined;
  const candidates = supported
    .map(parse)
    .filter((mine): mine is readonly [number, number] => mine !== undefined && mine[0] === theirs[0])
    .map((mine) => Math.min(mine[1], theirs[1]));
  return candidates.length === 0 ? undefined : `${theirs[0]}.${Math.max(...candidates)}`;
}
