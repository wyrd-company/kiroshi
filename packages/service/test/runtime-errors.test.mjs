import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  ERROR_CODES,
  INTERRUPTION_REASONS,
  INVALID_INPUT_REASONS,
  JOURNAL_OUTCOMES,
} from "@wyrd-company/kiroshi-service-contract";

import {
  DEFAULT_LIMITS,
  ERROR_HTTP_STATUS,
  INTERRUPTION_MESSAGES,
  INVALID_INPUT_MESSAGES,
} from "../src/runtime/index.mjs";

const ERROR_REF_PATH = fileURLToPath(new URL("../docs/runtime-error-reference.md", import.meta.url));

test("runtime error reference and runtime error maps stay in exact sync with service-contract schemas", () => {
  const doc = readFileSync(ERROR_REF_PATH, "utf8");

  // Every contract ErrorCode has an HTTP status mapping and is documented in the reference.
  assert.deepEqual(Object.keys(ERROR_HTTP_STATUS).sort(), [...ERROR_CODES].sort());
  for (const code of ERROR_CODES) {
    assert.ok(doc.includes(`\`${code}\``), `Error reference must document error code \`${code}\``);
    assert.ok(doc.includes(`\`${ERROR_HTTP_STATUS[code]}\``), `Error reference must document HTTP status for \`${code}\``);
  }
  assert.ok(doc.includes("`<plugin ID>/<code>`"), "Error reference must document plugin-qualified error codes");

  // Every InterruptionReason has a safe message and is documented.
  assert.deepEqual(Object.keys(INTERRUPTION_MESSAGES).sort(), [...INTERRUPTION_REASONS].sort());
  for (const reason of INTERRUPTION_REASONS) {
    assert.ok(doc.includes(`\`${reason}\``), `Error reference must document interruption reason \`${reason}\``);
  }

  // Every InvalidInputReason has a safe message and is documented.
  assert.deepEqual(Object.keys(INVALID_INPUT_MESSAGES).sort(), [...INVALID_INPUT_REASONS].sort());
  for (const reason of INVALID_INPUT_REASONS) {
    assert.ok(doc.includes(`\`${reason}\``), `Error reference must document invalid_input reason \`${reason}\``);
  }

  // Every JournalOutcome is documented.
  for (const outcome of JOURNAL_OUTCOMES) {
    assert.ok(doc.includes(`\`${outcome}\``), `Error reference must document journal outcome \`${outcome}\``);
  }

  // Key default limits are documented with matching values.
  for (const key of [
    "maxMemoryBytes",
    "maxRssBytes",
    "maxMessageBytes",
    "maxModuleBytes",
    "maxHostOperations",
    "defaultDeadlineMs",
    "startupTimeoutMs",
    "maxConcurrentPerUser",
    "maxConcurrentPerPlugin",
    "maxConcurrentTotal",
    "maxQueuedPerUser",
    "maxQueuedPerPlugin",
    "maxQueuedTotal",
  ]) {
    assert.ok(doc.includes(`\`${key}\``), `Error reference must document default limit \`${key}\``);
    assert.ok(doc.includes(`\`${DEFAULT_LIMITS[key]}\``), `Error reference must document value ${DEFAULT_LIMITS[key]} for \`${key}\``);
  }
});
