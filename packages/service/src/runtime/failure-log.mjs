// What the log says when a plugin's backend threw, ended early or was stopped: one `plugin-failed`
// event, for the owner of the machine and for the plugin's author. Callers never read any of it.
//
// `pluginSays` holds the author's words: the last lines of the backend's error output, with what it
// threw at the end. Every log entry is one line of JSON, so words inside a string of an entry
// cannot pass for an entry of their own.
import { stripVTControlCharacters } from "node:util";

const MAX_LINES = 20;
const MAX_LINE_LENGTH = 200;
/** How much of the error output is kept while the backend runs: room for those lines in any script. */
export const KEPT_OUTPUT_BYTES = MAX_LINES * MAX_LINE_LENGTH * 4;

const MAX_ENTRIES = 5;
const WINDOW_MS = 60_000;

/** The lines of a text that say something, each cut short and without characters that a terminal obeys or hides. */
export function linesOf(text) {
  return stripVTControlCharacters(text)
    .split(/[\n\r\u2028\u2029]+/u)
    .map((line) => line.replaceAll("\t", "  ").replace(/[\p{Cc}\p{Cf}]/gu, "").trimEnd().toWellFormed())
    .filter(Boolean)
    .map((line) => (line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH - 1).toWellFormed()}…` : line));
}

/** Answers a function that logs a failure, and leaves out what one plugin has beyond five in a minute. */
export function createFailureLog(log, clock = Date.now) {
  const windows = new Map();
  return ({ pluginId, output, ...failure }) => {
    const now = clock();
    let window = windows.get(pluginId);
    if (window === undefined || now >= window.until) windows.set(pluginId, (window = { until: now + WINDOW_MS, entries: 0 }));
    window.entries += 1;
    if (window.entries > MAX_ENTRIES) return;
    log("plugin-failed", {
      pluginId,
      ...failure,
      ...(output && { pluginSays: linesOf(output.toString("utf8")).slice(-MAX_LINES) }),
      ...(window.entries === MAX_ENTRIES && { quietUntil: new Date(window.until).toISOString() }),
    });
  };
}
