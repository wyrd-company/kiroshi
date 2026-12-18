#!/usr/bin/env node
// The stock comparison: runs the issue's acceptance scenario for stock Desktop with plugins off in
// two fresh, matched Desktop containers of the same release, one that stays on the bundled frontend
// and one that switches to the Kiroshi build served signed by the Kiroshi service, and compares
// what each surface showed and kept. See README.md in this folder.
//
//   node scripts/stock-comparison/compare.mjs --input release-inputs/v0.1.16.json \
//     --kiroshi <kiroshi build dir> --downloads <verified downloads dir> \
//     --image <signed-check image> --out <evidence dir> [--prefix <name>] [--cdp-port <port>] \
//     [--steps <regex>] [--keep]
//
// It exits 0 only when every step passed in both arms with the same facts and every mention of
// T3 Code that Kiroshi shows is reviewed; 1 otherwise. --steps runs only the matching steps after
// setup, to try a change; such a run always fails.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { checkDownloadRecord, loadReleaseInput } from "../release-input.mjs";
import { Desktop } from "../signed-check/desktop.mjs";
import { writeProject, writeReplayMath } from "../signed-check/fixtures.mjs";
import { Environment, expect, now, run, ServiceHost, waitFor } from "../signed-check/lib.mjs";
import { deepText } from "../signed-check/walk.mjs";
import { PREVIEW_URL, STEPS } from "./scenario.mjs";
import { ARMS, reportMarkdown, settle } from "./verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const kiroshiRoot = resolve(here, "..", "..");
const { values: options } = parseArgs({
  options: {
    input: { type: "string" },
    kiroshi: { type: "string" },
    downloads: { type: "string" },
    image: { type: "string" },
    out: { type: "string" },
    prefix: { type: "string" },
    "cdp-port": { type: "string", default: "19641" },
    steps: { type: "string" },
    node: { type: "string", default: dirname(dirname(process.execPath)) },
    "service-image": { type: "string", default: "node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5" },
    keep: { type: "boolean" },
  },
});
for (const name of ["input", "kiroshi", "downloads", "image", "out"]) {
  if (!options[name]) {
    process.stderr.write(`compare needs --${name}. See the usage at the top of this file.\n`);
    process.exit(2);
  }
}

const out = resolve(options.out);
const work = join(out, "work");
mkdirSync(work, { recursive: true });
const prefix = options.prefix ?? `kcmp-${randomBytes(3).toString("hex")}`;
const kiroshiBuild = resolve(options.kiroshi);
const dist = join(kiroshiBuild, "source", "apps", "web", "dist");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const ORIGIN = "http://127.0.0.1:3780";
const EMPTY_REVIEW = { reasons: [], contexts: [], noticeExceptions: [] };
let input = null;
let stepFilter = null;
let review = EMPTY_REVIEW;

// What this comparison does not establish. The report lists each; none counts as a pass.
const GAPS = [
  "Completed stock T3 Connect sign-in without Kiroshi authentication, the signed-in MCP dialog's images and device preview frames in a supported iOS Simulator: the operator moved these to final acceptance on the exact integrated candidate on 2026-12-17. Both arms stay signed out here.",
  "Turns use the stock Replay agent, so no provider account is involved; real providers such as Codex and Claude are not exercised.",
  "Git actions that need a text generation provider or a GitHub account (commit messages, push, pull requests) are not exercised; the Git action is creating and switching to a branch in the paired server's project.",
  "One Linux x64 Desktop under Xvfb and openbox with X11, launched without extra Chromium switches. macOS, Windows and Wayland sessions are not run here.",
  "Outage, first use of assets fetched at use, signed handovers, private HTTPS, tampering and Desktop startup and memory are the signed Desktop check's parts, not this comparison's.",
  "Pointer drag in the sidebar and window resizing are not exercised here; the sidebar and thread panel checks of the extension points cover row order, keyboard and resize against the stock reference.",
];

const results = { kind: "kiroshi-stock-comparison", result: "failed", startedAt: now(), prefix, stepsFilter: options.steps ?? null, provenance: null, arms: {}, steps: [], loads: [], notes: [] };
const save = () => writeFileSync(join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
const writeReport = (settled) => writeFileSync(join(out, "report.md"), reportMarkdown(results, settled));
save();
writeReport(settle({ steps: [], review: EMPTY_REVIEW, gaps: GAPS, expectedSteps: STEPS.length, stepsFilter: results.stepsFilter, notes: ["Stopped: run has not finished yet"] }));

// ---- Provenance ----

// The paths a Kiroshi build reads from this repository, as the signed check lists them: a build
// made at another revision counts only when these trees are the same at both.
const BUILD_INPUTS = ["derivation", "packages/frontend-extensions", "release-inputs", "scripts/kiroshi-build.mjs", "scripts/change-set.mjs", "scripts/stock-reference.mjs", "scripts/release-input.mjs", "scripts/upstream-build.mjs", "scripts/identity.mjs", "scripts/retention.mjs", "scripts/branding.mjs", "scripts/compare-output.mjs", "packages/service/src/protocol.mjs"];
const git = (...args) => run("git", ["-C", kiroshiRoot, ...args], { env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))) });
const treeOf = (revision) => Object.fromEntries(BUILD_INPUTS.map((path) => [path, git("rev-parse", `${revision}:${path}`)]));

function provenance() {
  const revision = git("rev-parse", "HEAD");
  const dirty = git("status", "--porcelain", "--untracked-files=no");
  expect(dirty === "", `The Kiroshi checkout has uncommitted changes:\n${dirty}`);
  const inputSha256 = sha256(readFileSync(resolve(options.input)));
  const report = JSON.parse(readFileSync(join(kiroshiBuild, "report.json"), "utf8"));
  const listing = readFileSync(join(kiroshiBuild, "dist.sha256"), "utf8");
  expect(report.kind === "kiroshi-build" && report.result === "passed", `The Kiroshi build report is ${report.kind} ${report.result}`);
  expect(report.inputSha256 === inputSha256, "The Kiroshi build used another release input");
  expect(report.output?.sha256 === sha256(listing), "dist.sha256 differs from the build report");
  expect(!report.kiroshi?.dirty, "The Kiroshi build was made from a checkout with changes");
  const sameInputs = report.kiroshi.revision === revision || JSON.stringify(treeOf(report.kiroshi.revision)) === JSON.stringify(treeOf(revision));
  expect(sameInputs, `The Kiroshi build was made at ${report.kiroshi.revision}, whose build inputs differ from ${revision}`);
  run("sha256sum", ["--check", "--strict", "--quiet"], { cwd: dist, input: listing });
  const record = JSON.parse(readFileSync(join(options.downloads, "desktop.json"), "utf8"));
  const verified = checkDownloadRecord(record, { input, revision: record.kiroshi?.revision ?? revision, platform: "linux-x64" });
  const image = JSON.parse(run("docker", ["image", "inspect", options.image]))[0];
  const labels = image.Config.Labels ?? {};
  expect(labels["dev.kiroshi.release.version"] === input.version, `The image is labelled for ${labels["dev.kiroshi.release.version"]}`);
  for (const kind of ["desktop", "server"]) expect(labels[`dev.kiroshi.${kind}.sha256`] === verified[kind].local.sha256, `The image did not install the verified ${kind} download`);
  return {
    kiroshiRevision: revision,
    buildInputTrees: treeOf(revision),
    releaseInput: { file: options.input, sha256: inputSha256, tag: input.tag, commit: input.commit, version: input.version },
    builds: { kiroshi: { revision: report.kiroshi.revision, sameRevision: report.kiroshi.revision === revision, files: report.output.files, listingSha256: report.output.sha256, sourceDifference: { tree: report.sourceDifference?.tree, patchSha256: report.sourceDifference?.patchSha256 }, checks: report.checks.map((item) => `${item.name} ${item.result}${item.tally ? ` (${item.tally})` : ""}`) } },
    downloads: Object.values(verified).map((asset) => ({ kind: asset.kind, name: asset.name, size: asset.local.size, sha256: asset.local.sha256 })),
    image: { name: options.image, id: image.Id, labels },
    serviceImage: options["service-image"],
    node: { host: process.version, runtime: run(join(options.node, "bin", "node"), ["--version"]) },
    docker: run("docker", ["version", "--format", "{{.Server.Version}}"]),
  };
}

// ---- Arms ----

const mounts = (pairs) => pairs.flatMap(([from, to, mode = "ro"]) => ["-v", `${from}:${to}:${mode}`]);

/** The facts about the desktop bridge each frontend gets, without any token. */
async function bridgeFacts(desktop) {
  return desktop.evaluate(async () => {
    const bridge = window.desktopBridge ?? {};
    let localServer = null;
    try {
      const bootstraps = await bridge.getLocalEnvironmentBootstraps?.();
      localServer = JSON.stringify(bootstraps, (key, value) => (/token|secret|bearer/iu.test(key) ? "(present)" : value));
    } catch (error) {
      localServer = `error ${error.message}`;
    }
    return { methods: Object.keys(bridge).sort(), localServer };
  });
}

async function runArm(arm, chromium, cdpPort) {
  const evidence = join(out, arm);
  mkdirSync(join(evidence, "shots"), { recursive: true });
  const environment = new Environment({ prefix: `${prefix}-${arm}`, evidence });
  const names = environment.names;
  const record = { arm, containers: [names.desktop], network: names.network, description: null };
  results.arms[arm] = record;
  run("docker", ["network", "create", names.network]);
  run("docker", ["run", "-d", "--name", names.desktop, "--network", names.network, "--shm-size=2g", "-p", `127.0.0.1:${cdpPort}:9223`, ...mounts([[join(kiroshiRoot, "scripts", "signed-check", "start.sh"), "/harness/start.sh"], [join(kiroshiRoot, "scripts", "signed-check", "desktop.sh"), "/harness/desktop.sh"], [join(work, "fixtures"), "/fixtures"], [options.node, "/opt/node"], [join(kiroshiBuild, "source"), "/work/t3code"]]), options.image, "/harness/start.sh"]);
  await waitFor(() => environment.exec(names.desktop, "test -f /tmp/ready && echo yes || true") === "yes", "The Desktop container did not become ready", 60_000, 500);
  record.hostname = run("docker", ["inspect", "-f", "{{.Config.Hostname}}", names.desktop]);
  let service = null;
  if (arm === "kiroshi") {
    mkdirSync(join(work, "state-kiroshi"), { recursive: true });
    mkdirSync(join(work, "logs-kiroshi"), { recursive: true });
    mkdirSync(join(work, "plugins"), { recursive: true });
    run("docker", ["run", "-d", "--name", names.loop, "--network", `container:${names.desktop}`, "--user", "1000:1000", ...mounts([[join(kiroshiRoot, "packages", "service"), "/service"], [dist, "/builds/kiroshi"], [join(work, "plugins"), "/plugins"], [join(work, "logs-kiroshi"), "/logs", "rw"], [join(work, "state-kiroshi"), "/state", "rw"]]), options["service-image"], "sleep", "infinity"]);
    record.containers.push(names.loop);
    const host = new ServiceHost(environment, { container: names.loop, origin: ORIGIN, listen: "127.0.0.1:3780", controlBase: 4100, label: "loop" });
    const process = host.start({ build: "/builds/kiroshi" });
    await host.ready(process);
    service = { host, process, fingerprint: host.events(process).find((event) => event.event === "ready")?.fingerprint ?? null };
    record.service = { origin: ORIGIN, fingerprint: service.fingerprint, source: "packages/service at the checked revision", image: options["service-image"] };
  }
  record.description = arm === "kiroshi" ? `fresh profile; set up in the bundled frontend, then View → Use Custom Frontend… ${ORIGIN}, the Kiroshi service serving the build signed from packages/service; container ${names.desktop} (${record.hostname})` : `fresh profile; set up in the bundled frontend and kept there, with View → Reload where the other arm switches; container ${names.desktop} (${record.hostname})`;
  save();
  const desktop = new Desktop(environment, { cdp: `http://127.0.0.1:${cdpPort}`, chromium, switches: [] });
  await desktop.launch([]);
  const context = { arm, environment, desktop, origin: ORIGIN, service, hostname: record.hostname, state: {}, loads: [], get page() { return desktop.page; }, bridge: () => bridgeFacts(desktop), deepText: () => deepText(desktop.page) };
  const observed = {};
  for (const step of STEPS) {
    const required = step.id === "bundled-setup" || step.id === "switch-frontend";
    const entry = { id: step.id, checks: [], facts: {}, identity: [], timing: [], startedAt: now() };
    observed[step.id] = entry;
    if (stepFilter && !required && !stepFilter.test(step.id)) {
      entry.skipped = "not selected by --steps";
      continue;
    }
    process.stderr.write(`==> ${arm} ${step.id}\n`);
    try {
      await step.run(context, entry);
    } catch (error) {
      entry.error = String(error.stack ?? error.message).split("\n").slice(0, 4).join("\n");
      process.stderr.write(`   ERROR ${entry.error.split("\n")[0]}\n`);
    }
    // Which frontend the window showed when the step ended; the identity audit reads Kiroshi's only.
    entry.frontend = await desktop.state().then((state) => (state.kiroshi ? "kiroshi" : state.customFrontend ? "custom" : "bundled"), () => null);
    for (const item of entry.checks.filter((item) => !item.ok)) process.stderr.write(`   FAIL ${item.name}: ${item.observed.slice(0, 200)}\n`);
    try {
      entry.screenshot = environment.screenshot(`${arm}-${step.id}`);
    } catch {}
    entry.finishedAt = now();
    save();
    if (required && (entry.error || entry.checks.some((item) => !item.ok))) {
      results.notes.push(`${arm}: ${step.id} failed, so the later steps did not run in this arm.`);
      break;
    }
  }
  results.loads.push(...context.loads.map((load) => ({ arm, ...load })));
  if (service) record.serviceLog = service.host.events(service.process).filter((event) => !["asset", "watch-open"].includes(event.event)).slice(-20);
  await desktop.disconnect();
  if (!options.keep) {
    for (const name of record.containers) {
      try {
        run("docker", ["rm", "-f", name]);
      } catch {}
    }
    try {
      run("docker", ["network", "rm", names.network]);
    } catch {}
  }
  return observed;
}

async function main() {
  review = JSON.parse(readFileSync(join(here, "identity-review.json"), "utf8"));
  stepFilter = options.steps ? new RegExp(options.steps, "u") : null;
  const cdpPort = Number(options["cdp-port"]);
  expect(Number.isInteger(cdpPort) && cdpPort > 0 && cdpPort < 65535, `Invalid --cdp-port: ${options["cdp-port"]}`);
  input = loadReleaseInput(resolve(options.input));
  results.provenance = provenance();
  save();
  const fixtures = join(work, "fixtures");
  const project = writeProject(fixtures);
  // A test the terminal step runs, in the project's committed files.
  mkdirSync(join(project, "test"), { recursive: true });
  writeFileSync(join(project, "test", "greeting.test.mjs"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\n\ntest("the greeting module says hello", () => {\n  assert.match(readFileSync(new URL("../src/greeting.ts", import.meta.url), "utf8"), /"hello"/u);\n});\n');
  // The container's start script expects the synthetic transcript the signed check uses; this
  // comparison does not register its agent.
  writeReplayMath(fixtures, join(kiroshiBuild, "source"));
  chmodSync(fixtures, 0o755);
  results.provenance.fixtures = { project: "scripts/signed-check/fixtures.mjs writeProject, plus test/greeting.test.mjs", previewUrl: PREVIEW_URL, launchSwitches: [] };
  const { chromium } = await import(join(kiroshiBuild, "source", "apps", "web", "node_modules", "playwright", "index.mjs"));
  const observed = {};
  for (const [index, arm] of ARMS.entries()) observed[arm] = await runArm(arm, chromium, cdpPort + index);
  results.steps = STEPS.map((step) => ({ id: step.id, title: step.title, surfaces: step.surfaces, bundled: observed.bundled?.[step.id] ?? null, kiroshi: observed.kiroshi?.[step.id] ?? null })).filter((step) => !(step.bundled?.skipped || step.kiroshi?.skipped));
}

try {
  await main();
} catch (error) {
  results.notes.push(`Stopped: ${error?.stack ?? error?.message ?? String(error)}`);
} finally {
  results.finishedAt = now();
  const settled = settle({
    steps: results.steps,
    review,
    gaps: GAPS,
    hosts: { bundled: results.arms.bundled?.hostname, kiroshi: results.arms.kiroshi?.hostname },
    expectedSteps: STEPS.length,
    stepsFilter: results.stepsFilter,
    notes: results.notes,
  });
  results.result = settled.result;
  results.settled = settled;
  save();
  writeReport(settled);
  process.stdout.write(`${results.result}: ${settled.passed}/${settled.total} steps; identity ${settled.identity.unreviewed.length} unreviewed, ${settled.identity.unexpectedWithoutNotice.length} unexpected without notice\n`);
  process.exit(results.result === "passed" ? 0 : 1);
}
