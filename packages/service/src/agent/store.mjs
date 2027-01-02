// The Agent role's private persistent store. Keeps the Agent's Ed25519 key pair, its enrollment
// identity (agent ID, Controller origin and pinned Controller identity key, approved server ID),
// the pairings it holds (records without credentials), private per-pairing credential files,
// pending deletion acknowledgements, and pending worker journal/termination reports.
import { join } from "node:path";

import { heldRecord, privateDirectory, readRecord, writeRecord } from "../extensions/store.mjs";
import { loadEd25519Identity } from "./crypto.mjs";

export const AGENT_KEY_FILE = "agent-key.pem";

/** Opens or initializes an Agent store at `dir` with mode 0700. */
export function openAgentStore(dir, { createKey = true } = {}) {
  const root = privateDirectory(dir);
  const credentialsDir = privateDirectory(join(root, "credentials"));
  const identity = loadEd25519Identity(join(root, AGENT_KEY_FILE), { create: createKey });

  const identityFile = join(root, "identity.json");
  const pairingsFile = join(root, "pairings.json");
  const deletionsFile = join(root, "pending-deletions.json");
  const journalFile = join(root, "journal-reports.json");
  const terminatedFile = join(root, "terminated-reports.json");
  const versionFile = join(root, "last-version.json");

  return {
    dir: root,
    identity,
    credentialFile: (pairingId) => join(credentialsDir, `${pairingId}.json`),

    readEnrollment: () => readRecord(identityFile, null),
    writeEnrollment: (record) => writeRecord(identityFile, record),

    /** The release that last started on this store. It only explains a change, and never selects a release. */
    readLastVersion: () => readRecord(versionFile, null)?.version,
    writeLastVersion: (version) => writeRecord(versionFile, { version }),

    readPairings: () => readRecord(pairingsFile, {}),
    holdPairings: (records) => heldRecord(pairingsFile, records),

    readPendingDeletions: () => readRecord(deletionsFile, []),
    writePendingDeletions: (deletions) => writeRecord(deletionsFile, deletions),

    readJournalReports: () => readRecord(journalFile, []),
    writeJournalReports: (reports) => writeRecord(journalFile, reports),

    readTerminatedReports: () => readRecord(terminatedFile, []),
    writeTerminatedReports: (reports) => writeRecord(terminatedFile, reports),
  };
}
