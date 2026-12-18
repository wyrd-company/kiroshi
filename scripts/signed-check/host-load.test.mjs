import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyRow, diagnosticRow, HOST_LOAD_SAMPLER } from "./host-load.mjs";

test("the sampler's rows count the run's containers, the harness and Docker as the check, and nothing else", () => {
  const row = classifyRow({ from: 0, to: 200, capacityMs: 3200, busyMs: 2000, groupsCpuMs: { "container:aaaaaaaaaaaa": 300, "container:bbbbbbbbbbbb": 700, harness: 40, docker: 20, "t3 project": 500, "dagu start": 100 } }, (id) => id === "aaaaaaaaaaaa");
  assert.deepEqual(row.check, { containers: 300, harness: 40, docker: 20 });
  assert.equal(row.checkMs, 360);
  assert.ok(!("groupsCpuMs" in row), "other processes' names stay in the sampler's own file");
});

test("the host load sampler never names Desktop's folder, which desktop.sh counts to see Desktop quit, and ends with its harness", () => {
  assert.doesNotMatch(HOST_LOAD_SAMPLER, /\/opt\/t3code-desktop\//u);
  assert.match(HOST_LOAD_SAMPLER, /process\.kill\(harness, 0\)/u);
});

test("published diagnostics name the check's containers, the harness and Docker, and sum every other process unnamed", () => {
  const row = diagnosticRow({ from: 0, to: 200, hostBusyPct: 60, cpuPressureMs: 3, groupsCpuMs: { "container:aaaaaaaaaaaa": 300, "container:bbbbbbbbbbbb": 700, harness: 40, docker: 20, "t3 project": 500, "dagu start": 100 } }, (id) => (id === "aaaaaaaaaaaa" ? "ksc-1-desktop" : null));
  assert.deepEqual(row.groupsCpuMs, { "container ksc-1-desktop": 300, "outside the check": 1300, harness: 40, docker: 20 });
});
