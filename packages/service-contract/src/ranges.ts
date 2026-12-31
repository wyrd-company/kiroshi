// Semantic version ranges for runtime requirements. The contract accepts this grammar, a subset
// of npm's, for release versions:
//
//   range      = set *( "||" set )
//   set        = comparator *( " " comparator )      every comparator in a set must hold
//   comparator = [ "<" | "<=" | ">" | ">=" | "=" | "^" | "~" ] partial
//   partial    = "*" | "x" | major [ "." minor [ "." patch ] ]  with "x" or "*" for missing parts
//
// A partial with missing parts is the x-range npm gives it (`26` is `>=26.0.0 <27.0.0`). `^` and
// `~` follow npm, including `^0.y.z`. Prerelease tags and hyphen ranges are outside the grammar:
// `parseRange` rejects them, so no requirement is evaluated by a rule other than npm's.
import { PACKAGE_VERSION_PATTERN } from "./schema.generated.ts";

type Version = readonly [major: number, minor: number, patch: number];
type Bound = { readonly version: Version; readonly inclusive: boolean };
type Interval = { readonly lower?: Bound; readonly upper?: Bound };

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function parseVersion(text: string): Version | undefined {
  if (!PACKAGE_VERSION_PATTERN.test(text) || text.includes("-")) return undefined;
  const [major, minor, patch] = text.split("+")[0]!.split(".").map(Number);
  return major === undefined || minor === undefined || patch === undefined ? undefined : [major, minor, patch];
}

type Partial = readonly [major?: number, minor?: number, patch?: number];

function parsePartial(text: string): Partial | undefined {
  if (text === "*" || text === "x" || text === "X" || text === "") return [];
  const parts = text.split(".");
  if (parts.length > 3) return undefined;
  const numbers: number[] = [];
  for (const [index, part] of parts.entries()) {
    if (part === "x" || part === "X" || part === "*") return parts.slice(index + 1).every((rest) => ["x", "X", "*"].includes(rest)) ? (numbers as unknown as Partial) : undefined;
    if (!/^(0|[1-9][0-9]*)$/.test(part)) return undefined;
    numbers.push(Number(part));
  }
  return numbers as unknown as Partial;
}

const filled = (partial: Partial): Version => [partial[0] ?? 0, partial[1] ?? 0, partial[2] ?? 0];

/** The version just past every version the partial matches, or undefined for `*`. */
function next(partial: Partial): Version | undefined {
  if (partial[0] === undefined) return undefined;
  if (partial[1] === undefined) return [partial[0] + 1, 0, 0];
  if (partial[2] === undefined) return [partial[0], partial[1] + 1, 0];
  return undefined;
}

function comparator(text: string): Interval | undefined {
  const match = /^(<=|>=|<|>|=|\^|~)?(.*)$/.exec(text);
  const operator = match?.[1] ?? "";
  const partial = parsePartial(match?.[2] ?? "");
  if (partial === undefined) return undefined;
  const low = filled(partial);
  const exact = partial[2] !== undefined;
  const upper = next(partial);
  switch (operator) {
    case "":
    case "=":
      if (partial[0] === undefined) return {};
      return exact ? { lower: { version: low, inclusive: true }, upper: { version: low, inclusive: true } } : { lower: { version: low, inclusive: true }, ...(upper && { upper: { version: upper, inclusive: false } }) };
    case ">=":
      return partial[0] === undefined ? {} : { lower: { version: low, inclusive: true } };
    case ">":
      if (partial[0] === undefined) return { upper: { version: [0, 0, 0], inclusive: false } };
      return exact ? { lower: { version: low, inclusive: false } } : upper ? { lower: { version: upper, inclusive: true } } : {};
    case "<":
      return partial[0] === undefined ? { upper: { version: [0, 0, 0], inclusive: false } } : { upper: { version: low, inclusive: false } };
    case "<=":
      if (partial[0] === undefined) return {};
      return exact ? { upper: { version: low, inclusive: true } } : upper ? { upper: { version: upper, inclusive: false } } : {};
    case "~": {
      if (partial[0] === undefined) return {};
      const end: Version = partial[1] === undefined ? [partial[0] + 1, 0, 0] : [partial[0], partial[1] + 1, 0];
      return { lower: { version: low, inclusive: true }, upper: { version: end, inclusive: false } };
    }
    case "^": {
      if (partial[0] === undefined) return {};
      const [major, minor, patch] = low;
      let end: Version;
      if (major > 0 || partial[1] === undefined) end = [major + 1, 0, 0];
      else if (minor > 0 || partial[2] === undefined) end = [0, minor + 1, 0];
      else end = [0, 0, patch + 1];
      return { lower: { version: low, inclusive: true }, upper: { version: end, inclusive: false } };
    }
    default:
      return undefined;
  }
}

function within(version: Version, interval: Interval): boolean {
  const { lower, upper } = interval;
  if (lower && (lower.inclusive ? compare(version, lower.version) < 0 : compare(version, lower.version) <= 0)) return false;
  if (upper && (upper.inclusive ? compare(version, upper.version) > 0 : compare(version, upper.version) >= 0)) return false;
  return true;
}

/** Parses a range into its sets of comparators, or returns undefined when it is outside the grammar. */
export function parseRange(range: string): readonly (readonly Interval[])[] | undefined {
  const sets: Interval[][] = [];
  for (const set of range.split("||")) {
    const words = set.trim().split(/\s+/).filter(Boolean);
    const intervals: Interval[] = [];
    for (const word of words.length === 0 ? ["*"] : words) {
      const interval = comparator(word);
      if (interval === undefined) return undefined;
      intervals.push(interval);
    }
    sets.push(intervals);
  }
  return sets;
}

/**
 * Orders two package versions by semantic version precedence: negative when `a` is older, 0 when
 * neither is. A prerelease is older than its release. Of the same release, a higher number as build
 * metadata is newer: the Controller counts with it how often a folder was installed again, so 1.0.0+2
 * comes after 1.0.0. Other build metadata does not count.
 */
export function comparePackageVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => {
    const [, release = "", prerelease] = /^([^-+]*)(?:-([^+]*))?/.exec(version) ?? [];
    const [major = 0, minor = 0, patch = 0] = release.split(".").map(Number);
    return { release: [major, minor, patch] as const, prerelease: prerelease?.split(".") };
  }) as [{ release: Version; prerelease?: string[] }, { release: Version; prerelease?: string[] }];
  const released = compare(left.release, right.release);
  if (released !== 0) return released;
  if (left.prerelease === undefined || right.prerelease === undefined) {
    return Number(left.prerelease === undefined) - Number(right.prerelease === undefined) || installNumber(a) - installNumber(b);
  }
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index += 1) {
    const [mine, theirs] = [left.prerelease[index], right.prerelease[index]];
    if (mine === theirs) continue;
    // Fewer identifiers are older, numbers compare as numbers, and a number is older than a word.
    if (mine === undefined || theirs === undefined) return mine === undefined ? -1 : 1;
    const [mineIsNumber, theirsIsNumber] = [/^[0-9]+$/.test(mine), /^[0-9]+$/.test(theirs)];
    if (mineIsNumber && theirsIsNumber) return Number(mine) - Number(theirs);
    if (mineIsNumber !== theirsIsNumber) return mineIsNumber ? -1 : 1;
    return mine < theirs ? -1 : 1;
  }
  return installNumber(a) - installNumber(b);
}

const installNumber = (version: string): number => Number(/\+([0-9]+)$/.exec(version)?.[1] ?? 0);

/** Whether two versions are the same release and differ in their build metadata at most. */
export const isSameRelease = (a: string, b: string): boolean => a.split("+")[0] === b.split("+")[0];

/** Whether a release version satisfies a range. Throws when either is outside the grammar. */
export function satisfiesRange(version: string, range: string): boolean {
  const parsed = parseVersion(version);
  if (parsed === undefined) throw new Error(`not a release version: ${version}`);
  const sets = parseRange(range);
  if (sets === undefined) throw new Error(`not a supported range: ${range}`);
  return sets.some((set) => set.every((interval) => within(parsed, interval)));
}
