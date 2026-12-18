// Durable per-role worker journal and crash recovery, built directly on
// `@wyrd-company/kiroshi-service-contract`'s `recoverJournal`, `acknowledgeReports` and
// `recordReports`.
//
// Each role keeps its own journal in its own private store (`<roleDir>/worker-journal.json`, mode
// 0600 inside mode 0700). Every commit writes a temporary file, fsyncs it, atomically renames it
// over the journal and fsyncs the directory.
import { join } from "node:path";

import { acknowledgeReports, isApiValue, recordReports, recoverJournal } from "@wyrd-company/kiroshi-service-contract";

import { privateDirectory, readRecord, writeRecord } from "../extensions/store.mjs";
import { isProcessRunning, terminateMatchingProcess } from "./process-identity.mjs";

export const JOURNAL_FILE = "worker-journal.json";

const EMPTY_STORE = Object.freeze({ version: 1, entries: [], recordedReports: [] });

function loadStore(file) {
  const data = readRecord(file, null);
  if (!data) return { version: 1, entries: [], recordedReports: [] };
  if (typeof data !== "object" || !Array.isArray(data.entries) || !Array.isArray(data.recordedReports)) {
    throw new Error(`Corrupt worker journal at ${file}.`);
  }
  return {
    version: 1,
    entries: data.entries,
    recordedReports: data.recordedReports,
  };
}

/**
 * Creates a durable worker journal bound to one role store directory (`controller` or `agent`).
 */
export function createWorkerJournal({ dir, role }) {
  if (role !== "controller" && role !== "agent") {
    throw new Error(`Worker journal role must be "controller" or "agent", got ${JSON.stringify(role)}.`);
  }
  const storeDir = privateDirectory(dir);
  const file = join(storeDir, JOURNAL_FILE);

  function save(store) {
    writeRecord(file, {
      version: 1,
      entries: store.entries,
      recordedReports: store.recordedReports,
    });
  }

  return {
    role,
    dir: storeDir,
    file,

    /** Returns the persisted open journal entries. */
    entries() {
      return loadStore(file).entries;
    },

    /** Returns the unacknowledged reports still stored in this role's journal. */
    pendingReports() {
      return loadStore(file).entries.flatMap((entry) => (entry.report ? [entry.report] : []));
    },

    /** Returns every report recorded by the Controller (its own and delivered Agent reports). */
    recordedReports() {
      return loadStore(file).recordedReports;
    },

    /**
     * Durably commits a journal entry transition (`starting`, `running`, or `ended`).
     * Closing an entry (`ended`) removes it from the open set so the journal stays bounded.
     */
    commit(entry) {
      const store = loadStore(file);
      const others = store.entries.filter((candidate) => candidate.entryId !== entry.entryId);
      const nextEntries = entry.state === "ended" ? others : [...others, entry];
      save({ ...store, entries: nextEntries });
      return entry;
    },

    /**
     * Recovers open entries on startup before starting any worker or accepting any work:
     * terminates every worker whose `(pid, startTime)` still matches an open entry (leaving reused
     * PIDs alone), writes a schema-valid `JournalReport` onto each open entry, and persists them
     * durably so they survive another crash before acknowledgement or delivery.
     */
    async recover({ isRunning = isProcessRunning, terminate = terminateMatchingProcess } = {}) {
      const store = loadStore(file);
      const recovery = recoverJournal(store.entries, isRunning);
      const terminated = [];
      for (const target of recovery.terminate) {
        const result = await terminate(target.pid, target.startTime);
        terminated.push({ ...target, ...result });
      }
      for (const entry of recovery.entries) {
        if (!entry.report || !isApiValue("JournalReport", entry.report)) {
          throw new Error(`Recovery produced invalid JournalReport for ${entry.entryId}.`);
        }
      }
      save({ ...store, entries: recovery.entries });
      const reports = recovery.entries.map((entry) => entry.report);
      return { terminated, entries: recovery.entries, reports };
    },

    /**
     * Deletes open entries whose reports the recipient acknowledged. Unacknowledged entries stay
     * persisted for the next delivery.
     */
    acknowledge(acknowledgedIds) {
      const store = loadStore(file);
      const remaining = acknowledgeReports(store.entries, acknowledgedIds);
      save({ ...store, entries: remaining });
      return remaining;
    },

    /**
     * Controller-only: applies the Controller's own recovered journal reports to its recorded
     * reports and closes those entries in a single atomic transaction.
     */
    applyControllerRecovery() {
      if (role !== "controller") {
        throw new Error("applyControllerRecovery is only valid for the Controller role.");
      }
      const store = loadStore(file);
      const ready = store.entries.filter((entry) => entry.report !== undefined);
      const delivered = ready.map((entry) => entry.report);
      const beforeCount = store.recordedReports.length;
      const { recorded, acknowledged } = recordReports(store.recordedReports, delivered);
      const remaining = acknowledgeReports(store.entries, acknowledged);
      save({ ...store, entries: remaining, recordedReports: recorded });
      return {
        recorded,
        newlyRecorded: recorded.slice(beforeCount),
        closedEntryIds: acknowledged,
      };
    },

    /**
     * Controller-only: durably records reports delivered by an Agent (deduplicated by `entryId`)
     * and returns the `entryId`s to acknowledge in `reconcile`.
     */
    recordDeliveredReports(deliveredReports) {
      if (role !== "controller") {
        throw new Error("recordDeliveredReports is only valid for the Controller role.");
      }
      for (const report of deliveredReports) {
        if (!isApiValue("JournalReport", report)) {
          throw new Error(`Delivered report does not satisfy JournalReport schema: ${JSON.stringify(report)}`);
        }
      }
      const store = loadStore(file);
      const { recorded, acknowledged } = recordReports(store.recordedReports, deliveredReports);
      save({ ...store, recordedReports: recorded });
      return { recorded, acknowledged };
    },
  };
}

export { EMPTY_STORE };
