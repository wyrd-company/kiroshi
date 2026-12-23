#!/usr/bin/env node
// Checks that a commit message file begins with a Conventional Commits header
// (or a Git-generated merge, revert, or autosquash header).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const GIT_GENERATED_HEADER = /^(?:Merge \S.*|Revert "\S.*"|(?:fixup|squash|amend)! \S.*)$/u;
const CONVENTIONAL_HEADER = /^[a-z][a-z0-9-]*(?:\([^()\r\n]+\))?!?: \S.*$/u;

export function validateCommitMessage(message) {
  const firstLine = message.split(/\r?\n/u)[0] ?? "";
  if (GIT_GENERATED_HEADER.test(firstLine) || CONVENTIONAL_HEADER.test(firstLine)) {
    return { ok: true, header: firstLine };
  }
  return {
    ok: false,
    header: firstLine,
    error: "Use a Conventional Commit header, e.g. feat(service): validate origin headers",
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const messageFile = process.argv[2];
  if (!messageFile || process.argv.length !== 3) {
    process.stderr.write("Usage: task lint:commit-msg -- MESSAGE_FILE\n");
    process.exit(1);
  }
  const result = validateCommitMessage(readFileSync(messageFile, "utf8"));
  if (!result.ok) {
    process.stderr.write(`${result.error}\n`);
    process.exit(1);
  }
}
