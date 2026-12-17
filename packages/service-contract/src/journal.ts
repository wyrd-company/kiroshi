// Worker lifetime: the order in which an owner (the Controller or an Agent) starts a worker,
// and how a restarted owner accounts for workers its journal still lists. The journal is the
// only record that survives the owner, so a report claims only what the journal proves.
import type { Identifier, JournalReport } from "./schema.generated.ts";

/**
 * A journal entry. `starting` is committed once the bootstrap reports its lifeline armed and
 * before the owner sends anything else. `running` is committed before the owner sends the
 * plugin module, so an entry still `starting` is positive evidence that no plugin code was
 * sent. `ended` closes the entry.
 */
export interface JournalEntry {
  readonly entryId: Identifier;
  readonly invocationId: Identifier;
  readonly recordId?: Identifier;
  readonly pid: number;
  /** The process start time the operating system gives, which tells a reused process ID apart. */
  readonly startTime: string;
  readonly state: "starting" | "running" | "ended";
  /** The report a restart wrote for this entry, kept until it is delivered. */
  readonly report?: JournalReport;
}

/** What an owner does to start a worker. Each step must finish before the next starts. */
export interface WorkerOwner {
  /** Create the lifeline, a pipe whose writing end only the owner holds. */
  createLifeline(): Promise<void>;
  /** Spawn the worker running only Kiroshi's bootstrap, which loads no plugin code. */
  spawnBootstrap(): Promise<void>;
  /** Wait for the bootstrap to report its watchdog reading the lifeline, with its process ID and start time. */
  awaitArmed(): Promise<{ readonly pid: number; readonly startTime: string }>;
  /** Durably write the entry to the owner's store. */
  commit(entry: JournalEntry): Promise<void>;
  /** Send the bootstrap the plugin module and the invocation. */
  sendModule(): Promise<void>;
}

/**
 * Starts a worker in the only allowed order: lifeline, bootstrap, armed report, `starting`
 * commit, `running` commit, then the module. No plugin code can run before the `running`
 * commit, and an owner that dies earlier leaves either an inert bootstrap or a `starting` entry.
 */
export async function startWorker(owner: WorkerOwner, entryId: Identifier, invocationId: Identifier, recordId?: Identifier): Promise<JournalEntry> {
  await owner.createLifeline();
  await owner.spawnBootstrap();
  const { pid, startTime } = await owner.awaitArmed();
  const starting: JournalEntry = { entryId, invocationId, ...(recordId !== undefined && { recordId }), pid, startTime, state: "starting" };
  await owner.commit(starting);
  const running: JournalEntry = { ...starting, state: "running" };
  await owner.commit(running);
  await owner.sendModule();
  return running;
}

export interface Recovery {
  /** Workers to terminate: their process ID and start time both match an open entry. */
  readonly terminate: readonly { readonly pid: number; readonly startTime: string }[];
  /** Every open entry, now carrying its report. They stay in the store until the report is delivered. */
  readonly entries: readonly JournalEntry[];
}

/**
 * What a restarted owner does with its journal before it starts any worker or accepts any work.
 * `isRunning` reports whether a process with that ID and start time is running now. A reused
 * process ID has another start time and is left alone. Recovery is repeatable: an owner that
 * crashes again before delivery runs it again over the same entries, and reports a worker it
 * already terminated as ended before restart.
 */
export function recoverJournal(entries: readonly JournalEntry[], isRunning: (pid: number, startTime: string) => boolean): Recovery {
  const terminate: { pid: number; startTime: string }[] = [];
  const open: JournalEntry[] = [];
  for (const entry of entries) {
    if (entry.state === "ended") continue;
    const running = isRunning(entry.pid, entry.startTime);
    if (running) terminate.push({ pid: entry.pid, startTime: entry.startTime });
    const subject = { entryId: entry.entryId, invocationId: entry.invocationId, ...(entry.recordId !== undefined && { recordId: entry.recordId }) };
    const report: JournalReport =
      entry.state === "starting"
        ? { ...subject, outcome: "not_loaded", progress: "not_started" }
        : { ...subject, outcome: running ? "terminated_at_restart" : "ended_before_restart", progress: "unknown" };
    open.push({ ...entry, report });
  }
  return { terminate, entries: open };
}

/** The entries left after the recipient acknowledged some reports. Unacknowledged reports stay for the next delivery. */
export function acknowledgeReports(entries: readonly JournalEntry[], acknowledged: readonly Identifier[]): readonly JournalEntry[] {
  return entries.filter((entry) => !acknowledged.includes(entry.entryId));
}

/**
 * Records delivered reports at the Controller, once per journal entry. A report delivered again,
 * because its acknowledgement was lost or the owner crashed again before it arrived, changes
 * nothing, and the Controller acknowledges it again so the owner can delete the entry.
 */
export function recordReports(recorded: readonly JournalReport[], delivered: readonly JournalReport[]): { readonly recorded: readonly JournalReport[]; readonly acknowledged: readonly Identifier[] } {
  const known = new Set(recorded.map((report) => report.entryId));
  const added = delivered.filter((report) => !known.has(report.entryId) && (known.add(report.entryId), true));
  return { recorded: [...recorded, ...added], acknowledged: delivered.map((report) => report.entryId) };
}
