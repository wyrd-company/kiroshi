// Matching people's values with the patterns that plugins declare. A regular expression can take
// hours for one unlucky value, and the Controller has one thread for everybody, so it stops a match
// after a while and refuses what it could not check. Node.js can stop a script, also in the middle of
// a match, which is why the matches run in one.
import { createContext, Script } from "node:vm";

/** How long the values of one plugin may take, as time of this thread, so a busy machine refuses nothing that is quick to check. */
export const PATTERN_LIMIT_MS = 100;
/** How many values that took too long are remembered. */
const REMEMBERED = 100;

const tooSlow = new Set();
const context = createContext(Object.create(null));
const script = new Script("for (const { expression, value } of checks) { begin(); results.push(expression.test(value)); }");
const keyOf = ({ expression, value }) => `${expression.source}\n${value}`;
const spent = (since) => {
  const { user, system } = process.threadCpuUsage(since);
  return (user + system) / 1000;
};

/**
 * Matches each value with its expression, in order, and returns the answers it had in time. A value
 * that took most of the time itself is not tried again, so one that a plugin's new version made slow
 * costs the limit once and not on every read.
 */
export function matchPatterns(checks) {
  const known = tooSlow.size === 0 ? -1 : checks.findIndex((check) => tooSlow.has(keyOf(check)));
  const open = known === -1 ? checks : checks.slice(0, known);
  const results = [];
  const started = process.threadCpuUsage();
  // Which value is being matched, and since when. On a busy machine a match can start over.
  let [at, begun] = [-1, started];
  const begin = () => {
    if (results.length !== at) [at, begun] = [results.length, process.threadCpuUsage()];
  };
  while (results.length < open.length) {
    const left = PATTERN_LIMIT_MS - spent(started);
    if (left <= 0) {
      if (spent(begun) < PATTERN_LIMIT_MS / 2) break;
      if (tooSlow.size >= REMEMBERED) tooSlow.delete(tooSlow.values().next().value);
      tooSlow.add(keyOf(open[results.length]));
      break;
    }
    Object.assign(context, { begin, checks: open.slice(results.length), results });
    try {
      script.runInContext(context, { timeout: Math.ceil(left) });
    } catch (error) {
      if (error.code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
    } finally {
      Object.assign(context, { begin: null, checks: null, results: null });
    }
  }
  return results;
}
