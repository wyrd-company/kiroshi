// Operating system process identity and memory inspection for worker journals and crash recovery.
// On Linux, `/proc/<pid>/stat` field 22 (`starttime`, clock ticks since boot) uniquely identifies a
// process instance alongside its PID so recovery never terminates a reused PID.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

let cachedPageSize = null;

function pageSizeBytes() {
  if (cachedPageSize !== null) return cachedPageSize;
  try {
    const out = execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const parsed = Number.parseInt(out, 10);
    cachedPageSize = Number.isInteger(parsed) && parsed > 0 ? parsed : 4096;
  } catch {
    cachedPageSize = 4096;
  }
  return cachedPageSize;
}

/**
 * Parses `/proc/<pid>/stat` text into `{ state, startTime }`, handling process names (`comm`) that
 * contain spaces or parentheses by splitting after the final `)`.
 */
export function parseLinuxProcStat(statText) {
  const closeIndex = statText.lastIndexOf(")");
  if (closeIndex === -1) return null;
  const rest = statText.slice(closeIndex + 2).trim();
  if (!rest) return null;
  const fields = rest.split(/\s+/u);
  // Field 0 after ") " is state (field 3 overall); field 19 after ") " is starttime (field 22 overall).
  const state = fields[0];
  const startTime = fields[19];
  if (!state || !startTime || !/^\d+$/u.test(startTime)) return null;
  return { state, startTime };
}

/**
 * Reads the OS process start time for `pid`, or returns `null` when the process does not exist or
 * is already dead/zombie.
 */
export function readProcessStartTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    let text;
    try {
      text = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return null;
    }
    const parsed = parseLinuxProcStat(text);
    if (!parsed) return null;
    if (parsed.state === "Z" || parsed.state === "X" || parsed.state === "x") return null;
    return parsed.startTime;
  }
  // Portable POSIX fallback for macOS / BSD development hosts.
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Returns true only when `pid` is live AND its OS start time matches `expectedStartTime`. */
export function isProcessRunning(pid, expectedStartTime) {
  if (typeof expectedStartTime !== "string" || expectedStartTime.length === 0) return false;
  const current = readProcessStartTime(pid);
  return current !== null && current === expectedStartTime;
}

/** Reads a live Linux process's resident set size (RSS) in bytes, or `null` if unavailable/exited. */
export function readProcessRssBytes(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform !== "linux") return null;
  let text;
  try {
    text = readFileSync(`/proc/${pid}/statm`, "utf8").trim();
  } catch {
    return null;
  }
  const fields = text.split(/\s+/u);
  const residentPages = Number.parseInt(fields[1] ?? "", 10);
  if (!Number.isInteger(residentPages) || residentPages < 0) return null;
  return residentPages * pageSizeBytes();
}

/**
 * Terminates a worker process with `SIGKILL` ONLY after verifying its OS start time still matches
 * `expectedStartTime`, so a reused PID is never signalled. Waits up to `waitMs` for it to exit.
 */
export async function terminateMatchingProcess(pid, expectedStartTime, { waitMs = 1000, pollMs = 10 } = {}) {
  if (!isProcessRunning(pid, expectedStartTime)) return { terminated: false, alreadyGone: true };
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (error && error.code === "ESRCH") return { terminated: false, alreadyGone: true };
    throw error;
  }
  const deadline = performance.now() + waitMs;
  while (performance.now() < deadline) {
    if (!isProcessRunning(pid, expectedStartTime)) return { terminated: true, alreadyGone: false };
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return { terminated: !isProcessRunning(pid, expectedStartTime), alreadyGone: false };
}
