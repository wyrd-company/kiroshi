// What an owner decides for a team: what a backend reads of it.
import type { ConfigReadResult } from "../src/index.ts";

/** What applied to an invocation when it was dispatched. */
export const configRead: Required<ConfigReadResult> = { baseRevision: 4, personalRevision: 2, settings: { format: "plain" }, owner: { project: "KIR" } };

export interface ConfigReadCase {
  readonly name: string;
  readonly backendContract: string;
  readonly expect: ConfigReadResult;
}

export const configReadCases: readonly ConfigReadCase[] = [
  { name: "a backend of contract 1.4 reads the plugin's owner settings beside the person's", backendContract: "1.4", expect: configRead },
  { name: "a backend of contract 1.1 is given what 1.1 defines", backendContract: "1.1", expect: { baseRevision: 4, personalRevision: 2, settings: { format: "plain" } } },
];
