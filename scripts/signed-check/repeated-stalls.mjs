// The repeated-stall part of the signed Desktop check. One unmodified Desktop session follows a
// trusted Kiroshi service through consecutive stalls of its watch stream, alternately a paused
// heartbeat on that session's watch and a blocked network path between that session and the
// service, while a second Desktop session with its own profile follows the same service process.
// After every stall Desktop's automatic reconnect reload and a native Reload must reach a usable
// window, and both sessions keep their work. See README.md in this folder.
//
// Stock Desktop gives up a watch after three missed 15-second heartbeats and opens a new one:
// https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/desktop/src/electron/FrontendServer.ts#L120-L157
// https://github.com/pingdotgg/t3code/blob/v0.1.16/apps/desktop/src/app/DesktopCustomFrontend.ts#L118-L138
// Session 1 runs with Chromium's network log, which shows which of Desktop's requests to the
// service stay open and how long the others took.
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { Desktop, VIEW } from "./desktop.mjs";
import { HostLoad } from "./host-load.mjs";
import { Environment, expect, now, run, sleep, waitFor } from "./lib.mjs";
import { documentProblems, stallEvidenceProblems } from "./stall-evidence.mjs";
import { assessTiming, needMoreBaselines, TIMING_RULE, waitClear } from "./timing-validity.mjs";
import { go } from "./walk.mjs";

const execFileAsync = promisify(execFile);

export const STALLS = 12;
// Longer than Desktop's three missed heartbeats, so Desktop gives up the watch during the block.
export const BLOCK_MS = 60_000;
const WATCH_PATH = "/@t3code/desktop-frontend";
// Session 1 is the check's Desktop, started as the container's user t3 (uid and gid 1001). Session
// 2 on loopback runs as the same user with group 1002, so the packet filter tells them apart.
const SESSION1_GID = 1001;
const SESSION2_USER = "1001:1002";
const MARK = "0x42";
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/**
 * Settles one stall cycle against the part's functional criteria and returns the failures, an
 * empty list when the cycle passed. Its timings are judged against their limits by
 * timing-validity.mjs, from the run's host load rows; see `timingMisses`.
 */
export function cycleFailures(cycle, loads = []) {
  const failures = [];
  const label = `${cycle.origin} stall ${cycle.index} (${cycle.kind})`;
  const s1 = cycle.session1;
  if (!s1.reconnect?.watch) failures.push(`${label}: Desktop opened no new watch within ${Math.round((s1.reconnect?.waitedMs ?? 0) / 1000)} s`);
  if (s1.automatic?.outcome !== "usable") failures.push(`${label}: the automatic reload ended: ${s1.automatic?.outcome ?? "unrecorded"}`);
  else failures.push(...problemMessages(`${label}: the automatic reload`, documentProblems(s1.automatic, loads, { reload: true })));
  if (s1.probe?.status !== 200) failures.push(`${label}: the signed probe got ${s1.probe?.status ?? s1.probe?.error}`);
  if (s1.reload?.outcome !== "usable") failures.push(`${label}: native Reload ended: ${s1.reload?.outcome ?? "unrecorded"} after ${s1.reload?.ms} ms`);
  else failures.push(...problemMessages(`${label}: native Reload`, documentProblems(s1.reload, loads, { reload: true })));
  if (!s1.work?.passed) failures.push(`${label}: session 1's work ${JSON.stringify(s1.work?.items ?? null)}`);
  const s2 = cycle.session2;
  if (!s2.sameDocument) failures.push(`${label}: session 2 left its document: ${JSON.stringify(s2.state)}`);
  if (s2.documentLoads !== 0) failures.push(`${label}: session 2 loaded ${s2.documentLoads} documents`);
  if (!s2.watchOpen) failures.push(`${label}: session 2's watch ${s2.watch} closed`);
  if (s2.newWatches) failures.push(`${label}: session 2 opened ${s2.newWatches} new watches`);
  if (!(s2.heartbeatAgeMs <= 20_000)) failures.push(`${label}: session 2's watch had no heartbeat for ${s2.heartbeatAgeMs} ms`);
  if (s2.probe?.status !== 200) failures.push(`${label}: session 2's signed probe got ${s2.probe?.status ?? s2.probe?.error}`);
  if (!s2.work?.passed) failures.push(`${label}: session 2's work ${JSON.stringify(s2.work?.items ?? null)}`);
  if (!cycle.service.sameInstance) failures.push(`${label}: the service instance changed`);
  if (!cycle.service.controlsOk) failures.push(`${label}: a direct control failed: ${JSON.stringify(cycle.service.controls)}`);
  if (!cycle.trust.unchanged) failures.push(`${label}: a saved source changed: ${JSON.stringify(cycle.trust)}`);
  if (cycle.trust.dialog) failures.push(`${label}: a dialog opened: ${JSON.stringify(cycle.trust.dialog)}`);
  return failures;
}

/**
 * The timing failures of stall `index`: its valid measurements over their valid limits, judged by
 * timing-validity.mjs from the run as recorded so far. Comparisons it cannot judge block the run
 * when it is settled (decisions.mjs); they never fail or pass it.
 */
export function timingMisses(timing, index) {
  return timing.comparisons.filter((comparison) => comparison.cycle === index && comparison.verdict === "fail").map((comparison) => comparison.message);
}

/** Failure messages for a document's problems from stall-evidence.mjs. */
const problemMessages = (label, { missing, violations }) => [...violations.map((violation) => `${label}: ${violation}`), ...(missing.length ? [`${label}: no record of ${missing.join(", ")}`] : [])];

/** A run's own failures beyond its cycles: too few stalls, a missing kind, or more retained watches. */
export function runFailures(record, loads = []) {
  const failures = [];
  const counts = record.cycles.map((cycle) => cycle.service?.session1Watches).filter((count) => typeof count === "number");
  if (record.cycles.length < STALLS) failures.push(`${record.origin}: ${record.cycles.length} stalls instead of ${STALLS}`);
  for (const kind of ["heartbeat", "network"]) if (!record.cycles.some((cycle) => cycle.kind === kind)) failures.push(`${record.origin}: no ${kind} stall`);
  if (counts.length && counts.at(-1) > counts[0]) failures.push(`${record.origin}: the service held ${counts.at(-1)} watches for session 1 after the last stall, ${counts[0]} after the first`);
  // The selection, the starts, the restart and the healthy Reloads; each stall's reloads fail in
  // cycleFailures.
  for (const problem of stallEvidenceProblems(record, loads).filter(({ label }) => !/: stall \d+ /u.test(label))) failures.push(...problemMessages(problem.label, problem));
  return failures;
}

/**
 * From Chromium's network log of a session: each request to `origin` with when it started and
 * ended (null while still open when the log ended), how long it waited for a connection, whether
 * Chromium's socket pool held it back because the host already had its six connections in use, and
 * for a watch whether its connection was still in use when the log ended. Times are Unix ms.
 */
export function watchRequests(text, origin) {
  const trimmed = text.trimEnd().replace(/,$/u, "");
  let log = null;
  for (const candidate of [trimmed, `${trimmed}]}`, `${trimmed}\n]}`]) {
    try {
      log = JSON.parse(candidate);
      break;
    } catch {}
  }
  log ??= JSON.parse(`${trimmed.slice(0, trimmed.lastIndexOf("},") + 1)}]}`);
  const types = Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([name, value]) => [value, name]));
  const phases = log.constants.logEventPhase;
  const errors = Object.fromEntries(Object.entries(log.constants.netError ?? {}).map(([name, value]) => [value, name]));
  const offset = Number(log.constants.timeTickOffset);
  const requests = new Map();
  // URL request -> stream job controller -> stream jobs -> socket, as the log links them.
  const controllerOf = new Map();
  const jobsOf = new Map();
  const socketOf = new Map();
  const stalledJobs = new Set();
  const socketInUse = new Map();
  let loggedUntilMs = 0;
  for (const event of log.events ?? []) {
    const at = Number(event.time) + offset;
    loggedUntilMs = Math.max(loggedUntilMs, at);
    const type = types[event.type];
    const id = event.source?.id;
    const dependency = event.params?.source_dependency?.id;
    if (type === "HTTP_STREAM_JOB_CONTROLLER_BOUND" && requests.has(id)) controllerOf.set(id, dependency);
    else if (type === "HTTP_STREAM_REQUEST_STARTED_JOB") jobsOf.set(id, [...(jobsOf.get(id) ?? []), dependency]);
    else if (type === "SOCKET_POOL_BOUND_TO_SOCKET") socketOf.set(id, dependency);
    else if (type === "SOCKET_POOL_STALLED_MAX_SOCKETS_PER_GROUP" || type === "SOCKET_POOL_STALLED_MAX_SOCKETS") stalledJobs.add(id);
    else if (type === "SOCKET_IN_USE") socketInUse.set(id, event.phase === phases.PHASE_BEGIN ? { job: dependency, since: at } : null);
    if (type === "URL_REQUEST_START_JOB" && event.params?.url?.startsWith(origin) && !requests.has(id)) {
      const url = new URL(event.params.url);
      requests.set(id, { path: url.pathname + url.search, startMs: at, endMs: null, netError: null, streamFrom: null, streamMs: null });
    }
    const request = requests.get(id);
    if (!request) continue;
    if (type === "HTTP_STREAM_REQUEST") {
      if (event.phase === phases.PHASE_BEGIN) request.streamFrom = at;
      else if (event.phase === phases.PHASE_END && request.streamFrom !== null) request.streamMs = at - request.streamFrom;
    }
    if (type === "REQUEST_ALIVE" && event.phase === phases.PHASE_END) {
      request.endMs = at;
      if (event.params?.net_error) request.netError = errors[event.params.net_error] ?? `net error ${event.params.net_error}`;
    }
  }
  const described = [...requests].map(([id, request]) => {
    const jobs = jobsOf.get(controllerOf.get(id)) ?? [];
    const socket = jobs.map((job) => socketOf.get(job)).find((value) => value !== undefined) ?? null;
    const { streamFrom, ...rest } = request;
    return {
      ...rest,
      // Still waiting for a connection when the request ended or the log ended.
      streamMs: request.streamMs ?? (streamFrom === null ? null : (request.endMs ?? loggedUntilMs) - streamFrom),
      stalledOnPool: jobs.some((job) => stalledJobs.has(job)),
      socket,
      socketInUseAtEnd: socket === null ? null : socketInUse.get(socket) != null && jobs.includes(socketInUse.get(socket).job),
    };
  });
  // Desktop follows one watch at a time, so a watch still open when the next one got its
  // connection is one Desktop gave up; keptAfterNextMs is how long Chromium kept it after that.
  const watches = described.filter((request) => request.path === WATCH_PATH);
  const connected = watches.filter((watch) => watch.socket !== null);
  for (const [index, watch] of connected.entries()) {
    const next = connected[index + 1];
    watch.keptAfterNextMs = next ? Math.max(0, (watch.endMs ?? loggedUntilMs) - next.startMs) : null;
  }
  return {
    loggedUntilMs,
    watches,
    others: described.filter((request) => request.path !== WATCH_PATH).map((request) => ({ ...request, ms: request.endMs === null ? null : request.endMs - request.startMs })),
  };
}

/** An environment for a second Desktop session: its own container, or its own group, display and home. */
class SessionEnvironment extends Environment {
  constructor(base, { container, user = null, display = ":99", home = "/home/t3", label }) {
    super({ prefix: base.prefix, evidence: base.evidence });
    this.names = { ...base.names, desktop: container };
    Object.assign(this, { user, display, home, label });
  }

  exec(container, script, extra = {}) {
    return run("docker", ["exec", "-i", ...(this.user ? ["-u", this.user] : []), container, "bash", "-c", script], extra);
  }

  desktopShell(script, extra) {
    return this.exec(this.names.desktop, `export DISPLAY=${this.display}; . /tmp/session.env 2>/dev/null; export HOME=${this.home}; cd ${this.home}; ${script}`, extra);
  }

  screenshot(name) {
    const file = `shots/${this.label}-${name}.png`;
    writeFileSync(join(this.evidence, file), execFileSync("docker", ["exec", this.names.desktop, "bash", "-c", `DISPLAY=${this.display} import -window root png:-`], { maxBuffer: 64 * 1024 * 1024 }));
    return file;
  }

  region(x, y, width, height) {
    return execFileSync("docker", ["exec", this.names.desktop, "bash", "-c", `DISPLAY=${this.display} import -window root -crop ${width}x${height}+${x}+${y} rgb:-`], { maxBuffer: 64 * 1024 * 1024 });
  }

  xdo(args) {
    return this.desktopShell(`W=$(xdotool search --onlyvisible --classname "com.t3tools.t3code" | head -1); xdotool windowactivate --sync $W >/dev/null 2>&1; ${args}`);
  }

  backendThreads() {
    const text = this.desktopShell(`/opt/t3-server/t3 thread list --project ${this.home}/project --json 2>/dev/null || echo '[]'`);
    try {
      return JSON.parse(text);
    } catch {
      return [];
    }
  }
}

/** Session 2's Desktop. Nothing in it goes through native input, so no key is left held. */
class SessionDesktop extends Desktop {
  constructor(environment, options) {
    super(environment, options);
    Object.assign(this, { launchCommand: options.launchCommand, quitCommand: options.quitCommand });
  }

  releaseHeldKeys() {
    return [];
  }

  async launch(switches = this.switches) {
    this.launchedAt = Date.now();
    this.environment.log("desktop-launch", { detail: `${this.environment.label}: ${this.environment.desktopShell(this.launchCommand(switches))} ${switches.join(" ")}`.trim() });
    await this.connect(90_000);
    this.placeWindow();
    return this.launchedAt;
  }

  async quit() {
    await this.disconnect();
    this.environment.log("desktop-quit", { detail: `${this.environment.label}: ${this.quitCommand()}` });
  }
}

/** Completes Desktop's first-run welcome in session 2's new profile and adds the synthetic project. */
async function welcome(desktop) {
  const page = desktop.page;
  await waitFor(async () => {
    const state = await desktop.state();
    return state.kiroshi !== null && state.customFrontend === true && /Skip for now/u.test(await page.evaluate(() => document.body.innerText));
  }, "Session 2 did not show Desktop's welcome in Kiroshi", 120_000, 500);
  await page.getByText("Skip for now").click();
  await page.getByRole("button", { name: "Start without an agent" }).click();
  await page.getByRole("button", { name: "Add project" }).first().click();
  await page.getByText("Local folder", { exact: true }).click();
  const field = page.getByPlaceholder("Enter path (e.g. ~/projects/my-app)");
  await field.fill("~/project/");
  await sleep(800);
  await field.press("Enter");
  await waitFor(async () => /^#\/draft\//u.test((await desktop.state()).hash), "Session 2's project did not open a draft", 30_000);
}

/** Saves the source as Desktop saves it when a user chooses the service, in the profile at `home`. */
const saveSourceScript = (home, saved) => `cd ${home}/.t3/userdata && /opt/node/bin/node -e 'const fs = require("node:fs"); const file = "desktop-settings.json"; const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {}; settings.customFrontend = ${JSON.stringify(saved)}; fs.writeFileSync(file, JSON.stringify(settings));'`;

/** A new profile in `home` as the container's start script makes one: the project and the Replay agent. */
const profileScript = (home, saved) => `set -e
mkdir -p ${home}/.t3/userdata ${home}/project
cp -R /fixtures/project/. ${home}/project/
git -C ${home}/project init -q -b main
git -c user.name=Synthetic -c user.email=synthetic@example.invalid -C ${home}/project add -A
git -c user.name=Synthetic -c user.email=synthetic@example.invalid -C ${home}/project commit -q -m "Synthetic start"
cat >${home}/.t3/userdata/settings.json <<'JSON'
{"providerInstances": {"devReplay": {"displayName": "Replay (dev)", "driver": "acpRegistry",
  "config": {"source": "local", "commandPath": "/opt/node/bin/node", "commandArgs": ["/work/t3code/apps/server/scripts/dev-replay-agent.ts"]}}}}
JSON
${saveSourceScript(home, saved)}`;

// A diagnostic sampler run in the check's Desktop and service containers while a run lasts: every
// 200 ms, the host's CPU use and CPU pressure, which /proc shows for the whole host, and the CPU
// time each group of the processes it can see used, by session and Desktop process type. It reads
// /proc only and writes one JSON line per interval to the file it is given. On the host running
// the check, host-load.mjs samples instead, for timing-validity.mjs.
export const SAMPLER = `
const fs = require("node:fs");
const out = process.argv[1];
const host = process.argv[2] === "host";
// Split, so that this script's own command line never names Desktop's folder, which desktop.sh
// counts to tell whether Desktop has quit.
const desktopDir = "/opt/t3code" + "-desktop/";
const labels = new Map();
const label = (pid) => {
  if (labels.has(pid)) return labels.get(pid);
  let value = "other";
  try {
    const args = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\\0").filter(Boolean);
    const gid = /Gid:\\s+(\\d+)/.exec(fs.readFileSync("/proc/" + pid + "/status", "utf8"))?.[1];
    const text = args.join(" ");
    const session = host ? "host" : gid === "1002" ? "session 2" : "session 1";
    if ((args[0] ?? "").includes(desktopDir)) {
      const type = /--type=([\\w-]+)/.exec(text)?.[1];
      const sub = /--utility-sub-type=([\\w.]+)/.exec(text)?.[1];
      value = session + " " + (type ? type + (sub ? " " + sub.split(".").at(-1) : "") : "browser");
    } else if ((args[1] ?? "").includes("kiroshi-service")) value = "service " + (/--origin (\\S+)/.exec(text)?.[1] ?? "");
    else value = session + " " + (args[0] ?? "?").split("/").at(-1) + (args[1] ? " " + args[1].split("/").at(-1) : "");
  } catch {}
  labels.set(pid, value);
  return value;
};
const read = () => {
  const cpu = fs.readFileSync("/proc/stat", "utf8").split("\\n")[0].trim().split(/\\s+/).slice(1).map(Number);
  let pressure = Number.NaN;
  try {
    pressure = Number(/some [^\\n]*total=(\\d+)/.exec(fs.readFileSync("/proc/pressure/cpu", "utf8"))?.[1] ?? Number.NaN);
  } catch {}
  const ticks = {};
  for (const pid of fs.readdirSync("/proc").filter((name) => /^\\d+$/.test(name) && Number(name) !== process.pid)) {
    try {
      const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      ticks[pid] = Number(fields[11]) + Number(fields[12]);
    } catch {}
  }
  return { t: Date.now(), busy: cpu[0] + cpu[1] + cpu[2] + cpu[5] + cpu[6] + cpu[7], total: cpu.reduce((sum, value) => sum + value, 0), pressure, ticks };
};
let previous = read();
setInterval(() => {
  const now = read();
  const groups = {};
  for (const [pid, value] of Object.entries(now.ticks)) {
    const used = value - (previous.ticks[pid] ?? value);
    if (used > 0) groups[label(pid)] = (groups[label(pid)] ?? 0) + used * 10;
  }
  fs.appendFileSync(out, JSON.stringify({ from: previous.t, to: now.t, hostBusyPct: Math.round(1000 * (now.busy - previous.busy) / Math.max(1, now.total - previous.total)) / 10, cpuPressureMs: (now.pressure - previous.pressure) / 1000, groupsCpuMs: groups }) + "\\n");
  previous = now;
}, 200);
`;

/** Starts the sampler in a container, as its own user; returns how to stop it and fetch its file. */
function startSampler(environment, container, name, nodePath) {
  const file = `/tmp/cpu-sampler-${name}.jsonl`;
  run("docker", ["exec", "-d", container, nodePath, "-e", SAMPLER, file]);
  return {
    file,
    stop(copyTo) {
      // The service image has no pkill; the same Node.js ends the sampler, sparing itself.
      run("docker", ["exec", container, nodePath, "-e", `const fs = require("node:fs"); for (const pid of fs.readdirSync("/proc").filter((name) => /^\\d+$/.test(name) && Number(name) !== process.pid)) { try { if (fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").includes(process.argv[1])) process.kill(Number(pid)); } catch {} }`, file]);
      try {
        run("docker", ["cp", `${container}:${file}`, copyTo]);
        return readFileSync(copyTo, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
}

/**
 * For each probe sample, what the diagnostics show around it: when the service answered it, how
 * long Desktop's network stack took for it, and the CPU the host and each process group used in
 * the sampler intervals that overlap it. Diagnostic only; no criterion reads it.
 */
export function probeContext(samples, { serviceTimes = new Map(), networkRequests = [], cpu = {} }) {
  return samples.map((sample) => {
    const request = networkRequests.find((candidate) => candidate.path.includes(`repeated-stall=${encodeURIComponent(sample.tag)}`));
    const from = sample.startedAtMs;
    const to = sample.endedAtMs;
    const around = (rows) => (rows ?? []).filter((row) => typeof from === "number" && row.to >= from - 100 && row.from <= to + 100);
    const top = (rows) => {
      const groups = {};
      for (const row of rows) for (const [group, ms] of Object.entries(row.groupsCpuMs)) groups[group] = (groups[group] ?? 0) + ms;
      return Object.entries(groups).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([group, ms]) => `${group} ${ms} ms`);
    };
    const host = around(cpu.host);
    return {
      tag: sample.tag,
      ms: sample.ms,
      at: typeof from === "number" ? new Date(from).toISOString() : null,
      serviceAnsweredAfterMs: serviceTimes.has(sample.tag) && typeof from === "number" ? Date.parse(serviceTimes.get(sample.tag)) - from : null,
      networkStackMs: request?.ms ?? null,
      networkStackStartAfterMs: request && typeof from === "number" ? Math.round(request.startMs - from) : null,
      resource: sample.resource ?? null,
      hostBusyPct: host.length ? Math.max(...host.map((row) => row.hostBusyPct)) : null,
      cpuPressureMs: host.length ? Math.round(host.reduce((sum, row) => sum + row.cpuPressureMs, 0)) : null,
      cpu: Object.fromEntries(Object.entries(cpu).map(([name, rows]) => [name, top(around(rows))])),
    };
  });
}

const networkAddress = (environment, container) => run("docker", ["inspect", "-f", `{{(index .NetworkSettings.Networks "${environment.names.network}").IPAddress}}`, container]);

/**
 * Runs the part: one run per origin in `ctx.origins`. `ctx` holds the check's environment, session
 * 1's Desktop, the service hosts and the helpers the part uses; see signed-check.mjs.
 */
export async function repeatedStalls(ctx, entry) {
  const { environment } = ctx;
  expect(ctx.networkImage, "The repeated-stall part needs --network-image, the packet filter helper built from scripts/signed-check/network");
  for (const origin of ctx.origins) expect(ctx.targets[origin], `--stall-origins names ${origin}; the origins are https and loopback`);
  // A helper in session 1's network namespace that changes its packet filter.
  environment.names.netctl = `${environment.prefix}-netctl`;
  run("docker", ["run", "-d", "--name", environment.names.netctl, "--network", `container:${environment.names.desktop}`, "--cap-add", "NET_ADMIN", ctx.networkImage, "sleep", "infinity"]);
  const filter = (rules) => run("docker", ["exec", environment.names.netctl, "sh", "-c", rules]);
  entry.networkHelper = { image: ctx.networkImage, iptables: filter("iptables -V"), capability: "NET_ADMIN in session 1's network namespace only" };
  // The rule its timings are judged by, as declared in timing-validity.mjs for this revision.
  entry.timingRule = { ...TIMING_RULE };
  entry.runs = [];
  try {
    for (const origin of ctx.origins) {
      const record = { origin, cycles: [], startedAt: now() };
      entry.runs.push(record);
      try {
        await originRun(ctx, entry, record, filter);
      } catch (error) {
        record.error = String(error.stack ?? error.message).split("\n").slice(0, 4).join("\n");
        ctx.fail(entry, `${origin}: ${record.error.split("\n")[0]}`);
      } finally {
        record.finishedAt = now();
        ctx.save();
      }
      for (const failure of runFailures(record, ctx.loads)) ctx.fail(entry, failure);
    }
  } finally {
    run("docker", ["rm", "-f", environment.names.netctl]);
  }
  // A run narrowed by --stall-origins, as a reviewer's replay of one origin is, cannot pass.
  for (const origin of Object.keys(ctx.targets)) if (!ctx.origins.includes(origin)) ctx.fail(entry, `${origin}: not run (--stall-origins ${ctx.origins.join(",")}); the part needs every origin`);
  return entry.runs.map((record) => ({ origin: record.origin, stalls: record.cycles.length, session1WatchesAfterFirst: record.cycles[0]?.service?.session1Watches ?? null, session1WatchesAfterLast: record.cycles.at(-1)?.service?.session1Watches ?? null, failedStalls: record.cycles.filter((cycle) => cycle.failures?.length).map((cycle) => cycle.index) }));
}

async function originRun(ctx, entry, record, filter) {
  const { environment, desktop } = ctx;
  const origin = record.origin;
  const target = ctx.targets[origin];
  const host = target.host;
  const netLog = `/tmp/netlog-repeated-stalls-${origin}.json`;
  // Mark session 1's connections to the service before it opens any, so a block drops them alone.
  const serviceAddress = origin === "loopback" ? "127.0.0.1" : networkAddress(environment, host.container);
  const markRule = `OUTPUT -p tcp --syn -d ${serviceAddress} --dport ${new URL(target.origin).port} -m owner --gid-owner ${SESSION1_GID} -j CONNMARK --set-mark ${MARK}`;
  filter(`iptables -t mangle -A ${markRule}`);
  // The host's load, for judging every timed measurement (timing-validity.mjs), and diagnostic CPU
  // samplers in session 1's container and the service's, which no criterion reads.
  const hostLoad = new HostLoad({ file: join(ctx.work, `cpu-host-${origin}.jsonl`), prefix: environment.prefix }).start();
  const samplers = {
    desktop: startSampler(environment, environment.names.desktop, `desktop-${origin}`, "/opt/node/bin/node"),
    service: startSampler(environment, host.container, `service-${origin}`, "node"),
  };
  record.waits = [];
  // Before each action the part starts and times: clear of the five-minute marks and of load
  // outside the check, up to the rule's cap. What it waited for is kept.
  const clear = async (label, protect, load = true) => {
    const waited = await waitClear({ label, protect, load, hostLoad });
    record.waits.push(waited);
    if (waited.waitedMs >= 1000) environment.log("timing-wait", { detail: `${origin} ${label}: ${waited.waitedMs} ms for ${waited.reasons.join(", ")}${waited.capped ? ", gave up at the cap" : ""}` });
    return waited;
  };
  // The run as recorded so far, judged by the rule from the host load rows read so far.
  const timingNow = async () => {
    await hostLoad.coverUntil(Date.now());
    return assessTiming({ ...record, hostLoad: hostLoad.record() });
  };
  const serviceTimes = new Map();
  const answered = (service, tags) => {
    // When the service answered each probe request, from its own list of recent requests.
    try {
      for (const request of host.control(service, "GET", "/requests")) {
        const tag = /repeated-stall=([^&]+)/u.exec(request.url ?? "")?.[1];
        if (tag && tags.some((candidate) => encodeURIComponent(candidate) === tag)) serviceTimes.set(decodeURIComponent(tag), request.at);
      }
    } catch {}
  };
  record.network = { markRule, block: `iptables -I OUTPUT -m connmark --mark ${MARK} -j DROP; iptables -I INPUT -m connmark --mark ${MARK} -j DROP`, blockMs: BLOCK_MS };
  let session2 = null;
  let relaunched = false;
  try {
    // Session 1 on this origin, then started again with the network log against a new process of
    // the same service, so the run starts with no watch left from earlier parts.
    if (desktop.savedSource()?.server !== target.origin) {
      const before = (await desktop.state().catch(() => null))?.timeOrigin ?? null;
      const since = Date.now();
      record.selection = await desktop.choose(target.origin, { shot: `stalls-${origin}-select` });
      const load = await desktop.waitUsable(since, { kind: "kiroshi", after: before, timeout: 90_000 });
      record.selection.document = startRecord(load, ctx.addLoad(startRow(`${origin}: select the service for this run`, load)));
      expect(load.usable, `Session 1 did not load Kiroshi from ${target.origin}`);
    }
    const saved1 = desktop.savedSource();
    expect(saved1?.server === target.origin, `Session 1 saved ${JSON.stringify(saved1)}`);
    await desktop.quit();
    relaunched = true;
    await host.stop(target.process);
    target.process = host.start({ build: "/builds/kiroshi" });
    await host.ready(target.process);
    const service = target.process;
    const ready = host.events(service).find((event) => event.event === "ready");
    const instance = host.control(service, "GET", "/status").instance;
    record.service = { process: service.name, instance, fingerprint: ready.fingerprint };
    const switches = [...ctx.switches, `--log-net-log=${netLog}`];
    record.session1 = { switches };
    let since = await desktop.launch(switches);
    const start1 = await desktop.waitUsable(since, { kind: "kiroshi", timeout: 90_000 });
    record.session1.start = startRecord(start1, ctx.addLoad(startRow(`${origin}: session 1 starts on its saved source with the network log`, start1)));
    expect(start1.usable, "Session 1 did not start on Kiroshi from its saved source");
    await desktop.waitRetention();
    const work1 = await ctx.buildWork(desktop, `stalls-${origin}`);
    record.session1.work = work1;

    // Session 2, from the same source address (loopback) or another (private HTTPS).
    session2 = await startSession2(ctx, origin, saved1);
    record.session2 = { ...session2.describe };
    const before2 = new Set(host.control(service, "GET", "/watches").map((watch) => watch.id));
    record.session2.switches = [...ctx.switches, `--log-net-log=${session2.netLog}`];
    if (origin === "https") session2.sampler = startSampler(environment, environment.names.desktop2, "second-https", "/opt/node/bin/node");
    since = await session2.desktop.launch(record.session2.switches);
    await welcome(session2.desktop);
    const start2 = await session2.desktop.waitUsable(since, { kind: "kiroshi", timeout: 60_000 });
    // Timed from Desktop's start, through the first-run welcome the check completes.
    record.session2.start = startRecord(start2, ctx.addLoad(startRow(`${origin}: session 2 starts on the saved source, usable after its first-run welcome`, start2)));
    expect(start2.usable, "Session 2 is not usable on Kiroshi after the welcome");
    await session2.desktop.waitRetention();
    const work2 = await ctx.buildWork(session2.desktop, `second-${origin}`);
    record.session2.work = work2;
    const opened2 = host.control(service, "GET", "/watches").filter((watch) => !before2.has(watch.id));
    expect(opened2.length === 1, `Session 2 opened ${opened2.length} watches at its start: ${JSON.stringify(opened2)}`);
    const watch2 = opened2[0];
    record.session2.watch = watch2;
    expect(watch2.remoteAddress.endsWith(session2.address), `Session 2's watch came from ${watch2.remoteAddress}, not ${session2.address}`);
    const saved2 = session2.desktop.savedSource();

    const probe = async (session, tag) => {
      // Three requests in a row; the probe's time is their median.
      const samples = [];
      for (let index = 1; index <= 3 && !samples.some((sample) => sample.status !== 200); index += 1) samples.push(await signedProbe(session, `${origin}-${tag}-${index}`));
      const failed = samples.find((sample) => sample.status !== 200);
      return { status: failed ? (failed.status ?? null) : 200, error: failed?.error ?? null, ms: median(samples.map((sample) => sample.ms ?? Number.POSITIVE_INFINITY)), samples };
    };
    const controls = () => directControls(ctx, origin, target, instance, ready.fingerprint);

    // A healthy baseline: probes and native Reloads in session 1 around an idle period longer than
    // Desktop's watch timeout, and probes in session 2. A round measured under load outside the
    // check sets no limit; it is kept, and another round follows, up to the rule's replacements.
    const baseline = { session1: [], session2: [] };
    record.baseline = baseline;
    for (let index = 1; ; index += 1) {
      await go(desktop.page, work1.route);
      await sleep(1000);
      await clear(`healthy signed probe ${index}`, TIMING_RULE.protect.probe);
      const probe1 = await probe(desktop, `baseline-${index}`);
      await clear(`healthy native Reload ${index}`, TIMING_RULE.protect.reload);
      const reload1 = await nativeReload(desktop, environment, `stalls-${origin}-baseline-${index}`);
      reload1.load = ctx.addLoad(loadRow(`${origin}: healthy native Reload ${index}`, reload1));
      await desktop.waitRetention().catch(() => null);
      await clear(`healthy session 2 probe ${index}`, TIMING_RULE.protect.probe);
      const probe2 = await probe(session2.desktop, `baseline-${index}-second`);
      baseline.session1.push({ probe: probe1, reload: reload1 });
      baseline.session2.push({ probe: probe2 });
      expect(probe1.status === 200 && reload1.outcome === "usable" && reload1.landing?.matches && typeof reload1.visibleMs === "number" && probe2.status === 200, `Healthy baseline ${index} failed: ${JSON.stringify({ probe1, reload1, probe2 })}`);
      if (index === 1) await sleep(50_000);
      if (index < TIMING_RULE.baselineRounds) continue;
      const judged = (await timingNow()).measurements.filter((measurement) => measurement.round !== null);
      if (!needMoreBaselines(judged)) break;
      environment.log("baseline-again", { detail: `${origin}: ${judged.filter((measurement) => measurement.validity !== "valid").map((measurement) => `${measurement.label} ${measurement.validity}`).join(", ")}` });
    }
    answered(service, [...baseline.session1, ...baseline.session2].flatMap((sample) => sample.probe.samples.map((probeSample) => probeSample.tag)));
    baseline.controls = await controls();
    baseline.watches = host.control(service, "GET", "/watches");
    // The limits as the rule sets them, for the report; settling the run judges them again.
    const limitsNow = (timing) => Object.fromEntries([["reloadMs", "reload"], ["probeMs", "probe"], ["session2ProbeMs", "session2Probe"], ["automaticMs", "automatic"]].map(([name, key]) => [name, timing.limits[key].ms]));
    record.limits = limitsNow(await timingNow());
    ctx.save();

    for (let index = 1; index <= STALLS; index += 1) {
      const kind = index % 2 === 1 ? "heartbeat" : "network";
      const cycle = { origin, index, kind, startedAt: now() };
      record.cycles.push(cycle);
      await go(desktop.page, work1.route).catch(() => {});
      await sleep(1000);
      // Begun so that Desktop's expected reconnect and automatic reload keep clear of a mark.
      await clear(`stall ${index} (${kind}) begins`, kind === "heartbeat" ? TIMING_RULE.protect.heartbeatStall : TIMING_RULE.protect.networkStall, false);
      const marker2 = await session2.desktop.mark();
      const state2 = await session2.desktop.state();
      await desktop.mark();
      const state1 = await desktop.state();
      const watchesBefore = host.control(service, "GET", "/watches");
      // Desktop follows the newest watch it opened; older ones are watches it gave up.
      const followed = watchesBefore.filter((watch) => watch.id !== watch2.id).at(-1);
      cycle.before = { watches: watchesBefore, followed: followed?.id ?? null, document: state1.timeOrigin };
      const eventsBefore = host.events(service).length;
      const cycleStart = Date.now();
      cycle.stalledAt = new Date(cycleStart).toISOString();
      if (kind === "heartbeat") host.control(service, "POST", `/watches/stall?watch=${followed.id}`);
      else {
        filter(`iptables -I OUTPUT 1 -m connmark --mark ${MARK} -j DROP && iptables -I INPUT 1 -m connmark --mark ${MARK} -j DROP`);
        environment.log("path-blocked", { detail: `session 1's connections to ${target.origin} for ${BLOCK_MS / 1000} s` });
        await sleep(BLOCK_MS);
        cycle.filterCounters = filter("iptables -L OUTPUT -v -n -x | sed -n 3p; iptables -L INPUT -v -n -x | sed -n 3p");
        filter(`iptables -D OUTPUT -m connmark --mark ${MARK} -j DROP && iptables -D INPUT -m connmark --mark ${MARK} -j DROP`);
        environment.log("path-restored", { detail: `session 1's connections to ${target.origin}` });
        cycle.unblockedAt = now();
      }
      // Desktop opens a new watch once it gives up the stalled one; after a block, once the path clears.
      const reconnectWithin = kind === "heartbeat" ? 90_000 : BLOCK_MS + 45_000;
      const watchEvent = await waitFor(() => host.events(service).slice(eventsBefore).find((event) => event.event === "watch-open" && event.watch !== watch2.id) ?? null, "no new watch", Math.max(1000, reconnectWithin - (Date.now() - cycleStart)), 200).catch(() => null);
      cycle.session1 = { reconnect: { watch: watchEvent?.watch ?? null, openedAt: watchEvent?.at ?? null, afterStallMs: watchEvent ? Date.parse(watchEvent.at) - cycleStart : null, waitedMs: Date.now() - cycleStart } };
      if (kind === "heartbeat") {
        // A transient stall: the watch's heartbeat resumes if the watch is still open.
        if (host.control(service, "GET", "/watches").some((watch) => watch.id === followed.id)) host.control(service, "POST", `/watches/resume?watch=${followed.id}`);
        cycle.resumedAt = now();
      }
      cycle.session1.automatic = await automaticReload(desktop, { before: state1.timeOrigin, watchOpenedAt: watchEvent ? Date.parse(watchEvent.at) : null, timeout: 40_000, expectedRoute: state1.hash });
      if (watchEvent) cycle.session1.automatic.load = ctx.addLoad(loadRow(`${origin}: stall ${index} (${kind}), Desktop's reload after its new watch`, cycle.session1.automatic));
      if (cycle.session1.automatic.outcome !== "usable") cycle.session1.automatic.screenshot = environment.screenshot(`stalls-${origin}-${index}-automatic`);
      if (cycle.session1.automatic.outcome === "usable") await desktop.waitRetention().catch(() => null);
      await go(desktop.page, work1.route).catch(() => {});
      await sleep(1000);
      await clear(`stall ${index} signed probe`, TIMING_RULE.protect.probe);
      cycle.session1.probe = await probe(desktop, `stall-${index}`);
      await clear(`stall ${index} native Reload`, TIMING_RULE.protect.reload);
      const controlsDuringReload = controls();
      cycle.session1.reload = await nativeReload(desktop, environment, `stalls-${origin}-${index}`);
      cycle.session1.reload.load = ctx.addLoad(loadRow(`${origin}: stall ${index} (${kind}), native Reload`, cycle.session1.reload));
      const reloadControls = await controlsDuringReload;
      if (cycle.session1.reload.outcome === "usable") await desktop.waitRetention().catch(() => null);
      cycle.session1.work = await ctx.checkWork(desktop, work1, { navigate: true });
      // Session 2: the same document, its watch still open and beating, no new watch, work intact.
      const state2After = await session2.desktop.state().catch((error) => ({ error: error.message }));
      const watchesAfter = host.control(service, "GET", "/watches");
      const watch2After = watchesAfter.find((watch) => watch.id === watch2.id);
      const events = host.events(service).slice(eventsBefore).filter((event) => event.event === "watch-open");
      cycle.session2 = {
        state: state2After,
        sameDocument: state2After.timeOrigin === state2.timeOrigin && state2After.marker === marker2 && !state2After.unavailable,
        documentLoads: session2.desktop.since(cycleStart, "load").length,
        watch: watch2.id,
        watchOpen: Boolean(watch2After),
        heartbeatAgeMs: watch2After ? Date.now() - Date.parse(watch2After.lastWriteAt) : null,
        // From another address its watches are its own; on loopback the watch staying open and no
        // document load show it did not reconnect.
        newWatches: origin === "loopback" ? null : events.filter((event) => event.remoteAddress?.endsWith(session2.address)).length,
      };
      await clear(`stall ${index} session 2 probe`, TIMING_RULE.protect.probe);
      cycle.session2.probe = await probe(session2.desktop, `stall-${index}-second`);
      answered(service, [...cycle.session1.probe.samples, ...cycle.session2.probe.samples].map((sample) => sample.tag));
      cycle.session2.work = await ctx.checkWork(session2.desktop, work2, { navigate: true });
      const status = host.control(service, "GET", "/status");
      const controlsAfter = await controls();
      cycle.service = {
        instance: status.instance,
        sameInstance: status.instance === instance,
        watches: watchesAfter,
        watchesOpened: events.map((event) => ({ watch: event.watch, at: event.at, remoteAddress: event.remoteAddress, remotePort: event.remotePort })),
        session1Watches: watchesAfter.filter((watch) => watch.id !== watch2.id).length,
        controls: { duringReload: reloadControls, after: controlsAfter },
        controlsOk: reloadControls.ok && controlsAfter.ok,
      };
      const saved1After = desktop.savedSource();
      const saved2After = session2.desktop.savedSource();
      cycle.trust = { unchanged: JSON.stringify(saved1After) === JSON.stringify(saved1) && JSON.stringify(saved2After) === JSON.stringify(saved2), session1: saved1After?.server ?? null, session2: saved2After?.server ?? null, dialog: desktop.activeDialog() };
      // Timing, judged by the rule from the run so far: valid misses fail; what it cannot judge is
      // reported here and blocks the run when it is settled.
      const timing = await timingNow();
      record.limits = limitsNow(timing);
      cycle.timing = timing.comparisons.filter((comparison) => comparison.cycle === index).map(({ key, value, limitMs, over, validity, verdict, load }) => ({ key, value, limitMs, over, validity, verdict, meanOutsidePct: load.meanOutsidePct ?? null, peakOutsidePct: load.peakOutsidePct ?? null }));
      cycle.failures = [...cycleFailures(cycle, ctx.loads), ...timingMisses(timing, index)];
      for (const failure of cycle.failures) ctx.fail(entry, failure);
      cycle.finishedAt = now();
      cycle.summary = { reconnectAfterStallMs: cycle.session1.reconnect.afterStallMs, automatic: cycle.session1.automatic.outcome, automaticAfterWatchMs: cycle.session1.automatic.afterWatchMs, probeMs: cycle.session1.probe.ms, reload: cycle.session1.reload.outcome, reloadMs: cycle.session1.reload.ms, work: cycle.session1.work.passed, session1Watches: cycle.service.session1Watches, session2: cycle.session2.sameDocument && cycle.session2.watchOpen && cycle.session2.documentLoads === 0, session2ProbeMs: cycle.session2.probe.ms, session2Work: cycle.session2.work.passed, controls: cycle.service.controlsOk, timing: Object.fromEntries(cycle.timing.map((comparison) => [comparison.key, comparison.verdict])) };
      environment.log("stall-cycle", { detail: `${origin} ${index} ${kind}: ${JSON.stringify(cycle.summary)}` });
      ctx.save();
      // Three failed stalls in a row establish the failure; the run records them and stops.
      if (record.cycles.length >= 3 && record.cycles.slice(-3).every((recorded) => recorded.failures.length)) {
        record.stoppedEarly = `after ${index} stalls, the last three failed`;
        break;
      }
    }
    record.watchesAtEnd = host.control(service, "GET", "/watches");
  } finally {
    const secondNetLog = join(ctx.work, `netlog-repeated-stalls-${origin}-second.json`);
    if (session2) await session2.stop(secondNetLog, join(ctx.work, `cpu-second-${origin}.jsonl`)).catch((error) => ctx.fail(entry, `${origin}: stopping session 2: ${error.message}`));
    record.hostLoad = hostLoad.stop();
    const cpu = { desktop: samplers.desktop.stop(join(ctx.work, `cpu-desktop-${origin}.jsonl`)), service: samplers.service.stop(join(ctx.work, `cpu-service-${origin}.jsonl`)), host: hostLoad.diagnosticRows(), second: session2?.samplerRows ?? [] };
    filter(`iptables -D OUTPUT -m connmark --mark ${MARK} -j DROP 2>/dev/null; iptables -D INPUT -m connmark --mark ${MARK} -j DROP 2>/dev/null; iptables -t mangle -D ${markRule}`);
    if (target.process) record.serviceEvents = host.events(target.process).filter((event) => /^watch/u.test(event.event));
    // Session 1's network log stays in work/ and is not published; the record keeps what it shows.
    // Session 1 then continues with the check's usual switches.
    if (relaunched) {
      await desktop.quit().catch((error) => ctx.fail(entry, `${origin}: quitting session 1: ${error.message}`));
      try {
        const copy = join(ctx.work, `netlog-repeated-stalls-${origin}.json`);
        run("docker", ["cp", `${environment.names.desktop}:${netLog}`, copy]);
        record.networkLog = { switch: `--log-net-log=${netLog}`, file: `work/netlog-repeated-stalls-${origin}.json`, ...watchRequests(readFileSync(copy, "utf8"), target.origin) };
      } catch (error) {
        record.networkLogError = error.message;
      }
      try {
        const second = watchRequests(readFileSync(secondNetLog, "utf8"), target.origin);
        record.session2 ??= {};
        record.session2.networkLog = { switch: `--log-net-log=${session2?.netLog}`, file: `work/netlog-repeated-stalls-${origin}-second.json`, watches: second.watches, probeRequests: second.others.filter((request) => request.path.includes("repeated-stall=")) };
      } catch (error) {
        record.session2 ??= {};
        record.session2.networkLogError = error.message;
      }
      const samplesOf = (key) => [...(record.baseline?.[key] ?? []).map((sample) => sample.probe), ...record.cycles.map((cycle) => cycle[key]?.probe)].flatMap((probe) => probe?.samples ?? []);
      record.probeDiagnostics = {
        note: "diagnostic only: when the service answered each probe, how long Desktop's network stack took, and the CPU used around it",
        session1: probeContext(samplesOf("session1"), { serviceTimes, networkRequests: record.networkLog?.others ?? [], cpu: { host: cpu.host, desktop: cpu.desktop, service: cpu.service } }),
        session2: probeContext(samplesOf("session2"), { serviceTimes, networkRequests: record.session2?.networkLog?.probeRequests ?? [], cpu: { host: cpu.host, desktop: origin === "https" ? cpu.second : cpu.desktop, service: cpu.service } }),
      };
      const since = await desktop.launch();
      const restart = await desktop.waitUsable(since, { kind: "kiroshi", timeout: 90_000 });
      record.session1 ??= {};
      record.session1.end = startRecord(restart, ctx.addLoad(startRow(`${origin}: session 1 starts again with the usual switches`, restart)));
    }
  }
}

/** Starts session 2's processes or container and returns its Desktop, its source address and its stop. */
async function startSession2(ctx, origin, saved) {
  const { environment } = ctx;
  if (origin === "loopback") {
    // The same container and source address as session 1: a second Desktop under group 1002 with
    // its own home, display, window manager and DevTools port.
    const home = "/home/t3/second";
    const env = new SessionEnvironment(environment, { container: environment.names.desktop, user: SESSION2_USER, display: ":98", home, label: "second-loopback" });
    env.exec(environment.names.desktop, `${profileScript(home, saved)}
(Xvfb :98 -screen 0 1440x900x24 -nolisten tcp >${home}/xvfb.log 2>&1 &)
for _ in $(seq 100); do DISPLAY=:98 xdotool getdisplaygeometry >/dev/null 2>&1 && break; sleep 0.1; done
(DISPLAY=:98 openbox >${home}/openbox.log 2>&1 &)
(socat TCP-LISTEN:9225,fork,reuseaddr,bind=0.0.0.0 TCP:127.0.0.1:9224 >${home}/socat.log 2>&1 &)
echo started`);
    const desktop = new SessionDesktop(env, {
      cdp: `http://${networkAddress(environment, environment.names.desktop)}:9225`,
      chromium: ctx.chromium,
      switches: ctx.switches,
      launchCommand: (switches) => `T3CODE_DISABLE_AUTO_UPDATE=1 nohup /opt/t3code-desktop/AppRun --remote-debugging-port=9224 ${switches.join(" ")} >>${home}/desktop.log 2>&1 & echo "launched $(date -u +%FT%T.%3NZ)"`,
      // As the container's user in its own group, so the signal never reaches the shell that sends it.
      quitCommand: () => run("docker", ["exec", environment.names.desktop, "bash", "-c", `pkill -TERM -G 1002 -f /opt/t3code-desktop/ || true; for _ in $(seq 80); do pgrep -G 1002 -f /opt/t3code-desktop/ >/dev/null || break; sleep 0.25; done; echo "quit; processes left: $(pgrep -c -G 1002 -f /opt/t3code-desktop/ || true)"`]),
    });
    return {
      desktop,
      address: "127.0.0.1",
      describe: { placement: "the same container as session 1: its network namespace and source address 127.0.0.1, with its own home, display :98 and group 1002", home },
      netLog: `${home}/netlog-second-loopback.json`,
      async stop(copyNetLogTo) {
        await desktop.quit();
        if (copyNetLogTo) run("docker", ["cp", `${environment.names.desktop}:${home}/netlog-second-loopback.json`, copyNetLogTo]);
        run("docker", ["exec", environment.names.desktop, "bash", "-c", "pkill -KILL -G 1002 || true"]);
        // The container's first process does not reap, so ended processes stay as zombies.
        const live = () => run("docker", ["exec", environment.names.desktop, "bash", "-c", "ps -G 1002 -o stat=,args= | grep -v '^Z' || true"]);
        await waitFor(() => live() === "", "Session 2's processes did not end", 15_000, 250).catch((error) => {
          throw new Error(`${error.message}: ${live()}`);
        });
      },
    };
  }
  // Another source address: a second container on the run's network, prepared as session 1's is.
  const container = `${environment.prefix}-desktop2`;
  environment.names.desktop2 = container;
  const mounts = (pairs) => pairs.flatMap(([from, to]) => ["-v", `${from}:${to}:ro`]);
  run("docker", ["run", "-d", "--name", container, "--network", environment.names.network, "--shm-size=2g", "-p", `127.0.0.1:${ctx.cdpPort + 1}:9223`, ...mounts([[join(ctx.here, "start.sh"), "/harness/start.sh"], [join(ctx.here, "desktop.sh"), "/harness/desktop.sh"], [join(ctx.work, "fixtures"), "/fixtures"], [ctx.node, "/opt/node"], [join(ctx.builds.kiroshi, "source"), "/work/t3code"], [join(ctx.work, "tls", "ca.pem"), "/ca/ca.pem"]]), ctx.image, "/harness/start.sh"]);
  await waitFor(() => environment.exec(container, "test -f /tmp/ready && echo yes || true") === "yes", "Session 2's container did not become ready", 60_000, 500);
  const env = new SessionEnvironment(environment, { container, label: "second-https" });
  env.desktopShell(saveSourceScript("/home/t3", saved));
  const desktop = new SessionDesktop(env, {
    cdp: `http://127.0.0.1:${ctx.cdpPort + 1}`,
    chromium: ctx.chromium,
    switches: ctx.switches,
    launchCommand: (switches) => `/harness/desktop.sh launch ${switches.join(" ")}`,
    quitCommand: () => env.desktopShell("/harness/desktop.sh kill"),
  });
  const address = networkAddress(environment, container);
  return {
    desktop,
    address,
    describe: { placement: `a second container on the run's network, source address ${address}; session 1 connects from its own container's address`, container },
    netLog: "/tmp/netlog-second-https.json",
    sampler: null,
    async stop(copyNetLogTo, copySamplerTo) {
      await desktop.quit();
      if (copyNetLogTo) run("docker", ["cp", `${container}:/tmp/netlog-second-https.json`, copyNetLogTo]);
      this.samplerRows = this.sampler?.stop(copySamplerTo) ?? [];
      run("docker", ["rm", "-f", container]);
    },
  };
}

/** Reads the signed configuration through Desktop, tagged, timed in the window. */
async function signedProbe(desktop, tag) {
  try {
    const sample = await desktop.evaluate(async (url) => {
      const started = performance.now();
      // When it ran, and the window's own timing of the request, for diagnosis.
      const times = (ended) => {
        const entry = performance.getEntriesByName(new URL(url, location.href).href).at(-1);
        return { startedAtMs: performance.timeOrigin + started, endedAtMs: performance.timeOrigin + ended, resource: entry ? { startTime: entry.startTime - started, fetchStart: entry.fetchStart - started, responseStart: entry.responseStart - started, responseEnd: entry.responseEnd - started, duration: entry.duration } : null };
      };
      try {
        const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(36_000) });
        const body = await response.text();
        const ended = performance.now();
        return { status: response.status, ms: Math.round(ended - started), origin: response.ok ? JSON.parse(body).origin : null, ...times(ended) };
      } catch (error) {
        const ended = performance.now();
        return { error: error.name, ms: Math.round(ended - started), ...times(ended) };
      }
    }, `/kiroshi-config.json?repeated-stall=${encodeURIComponent(tag)}`, 39_000);
    return { tag, ...sample };
  } catch (error) {
    return { error: String(error.message).split("\n")[0] };
  }
}

/**
 * Waits for the window's next document after `before`, timed from `since`: Desktop's unavailable
 * page, or a usable Kiroshi window. The route it landed on is read as soon as the window is usable,
 * before any navigation, work check or other action could change it; then the check's own
 * measurement times the DOM check and the first frame whose sidebar shows text.
 */
export async function nextDocument(desktop, { before, since, timeout, expectedRoute }) {
  const result = { outcome: `no new document within ${Math.round(timeout / 1000)} s`, domReadyMs: null, visibleMs: null, landing: null, timeOrigin: null };
  while (Date.now() - since < timeout) {
    const state = await desktop.state().catch(() => null);
    if (state && state.timeOrigin !== before) {
      result.timeOrigin = state.timeOrigin;
      if (state.unavailable) {
        result.outcome = "unavailable";
        result.unavailableAfterMs = Date.now() - since;
        break;
      }
      if (state.kiroshi !== null && state.customFrontend === true && (await desktop.appReady())) {
        const landed = await desktop.state().catch(() => null);
        result.landing = { hash: landed?.hash ?? null, expected: expectedRoute, matches: landed?.hash === expectedRoute };
        const timed = await desktop.waitUsable(since, { kind: "kiroshi", after: before, timeout: 15_000 });
        result.outcome = timed.usable ? "usable" : "usable, then not";
        result.domReadyMs = timed.domReadyMs ?? null;
        result.visibleMs = timed.visibleMs ?? null;
        break;
      }
    }
    await sleep(100);
  }
  return result;
}

/** What the part keeps of a start: its times, its document and the index of its load row. */
const startRecord = (load, index) => ({ usable: load.usable, domReadyMs: load.domReadyMs ?? null, visibleMs: load.visibleMs ?? null, timeOrigin: load.state?.timeOrigin ?? null, load: index });

/** A start's row for the check's list of every document load, from Desktop's waitUsable. */
const startRow = (trigger, load) => ({ part: "repeated-stalls", trigger, kind: "kiroshi", usable: load.usable, domReadyMs: load.domReadyMs ?? null, visibleMs: load.visibleMs ?? null, timeOrigin: load.state?.timeOrigin ?? null, unavailable: load.state?.unavailable ?? null });

/** A document's row for the check's list of every document load. */
const loadRow = (trigger, document) => ({ part: "repeated-stalls", trigger, kind: "kiroshi", usable: document.outcome === "usable", domReadyMs: document.domReadyMs, visibleMs: document.visibleMs, timeOrigin: document.timeOrigin, unavailable: document.outcome === "unavailable", landing: document.landing });

/**
 * Native View → Reload through the X server, timed from the click to the new document, which must
 * land on the route the window showed before.
 */
async function nativeReload(desktop, environment, label) {
  const shown = await desktop.state().catch(() => null);
  await desktop.openViewMenu();
  const start = Date.now();
  environment.desktopShell(`xdotool mousemove 229 ${127 + VIEW.reload * 29} click 1`);
  environment.log("view-menu", { row: VIEW.reload, detail: `reload (${label})` });
  desktop.releaseHeldKeys(`View → Reload (${label})`);
  const document = await nextDocument(desktop, { before: shown?.timeOrigin ?? null, since: start, timeout: 65_000, expectedRoute: shown?.hash ?? null });
  const result = { clickedAt: new Date(start).toISOString(), ...document, ms: document.domReadyMs ?? document.unavailableAfterMs ?? Date.now() - start };
  if (result.outcome !== "usable") result.screenshot = environment.screenshot(`${label}-reload`);
  return result;
}

/** Desktop's own reload after the new watch, timed from the watch's acceptance. */
async function automaticReload(desktop, { before, watchOpenedAt, timeout, expectedRoute }) {
  if (watchOpenedAt === null) return { outcome: "no new watch, so no reload", afterWatchMs: null, domReadyMs: null, visibleMs: null, landing: null };
  const document = await nextDocument(desktop, { before, since: watchOpenedAt, timeout, expectedRoute });
  return { ...document, afterWatchMs: document.domReadyMs };
}

/**
 * The service's health check and a signed request for its configuration, from the service's own
 * host to the same origin, outside Desktop's connections: both must answer 200 with the run's
 * fingerprint and instance.
 */
async function directControls(ctx, origin, target, instance, fingerprint) {
  const script = `
    const { randomBytes } = require("node:crypto");
    const sample = async (path, signed) => {
      const start = performance.now();
      try {
        const response = await fetch(process.argv[1] + path, { headers: signed ? { "x-t3code-desktop-frontend": randomBytes(16).toString("hex") } : {}, signal: AbortSignal.timeout(5000) });
        const body = await response.json();
        return { status: response.status, ms: Math.round(performance.now() - start), fingerprint: body.fingerprint, origin: body.origin, signed: response.headers.has("x-t3code-frontend-proof"), instance: response.headers.get("x-t3code-desktop-frontend") };
      } catch (error) {
        return { error: error.name, ms: Math.round(performance.now() - start) };
      }
    };
    Promise.all([sample("/healthz", false), sample("/kiroshi-config.json?repeated-stall-control=" + Date.now(), true)]).then(([health, signed]) => console.log(JSON.stringify({ health, signed })));`;
  // The private service's container trusts the synthetic authority only for this control.
  if (origin === "https" && !ctx.controlCa) {
    run("docker", ["cp", join(ctx.work, "tls", "ca.pem"), `${target.host.container}:/tmp/stall-control-ca.pem`]);
    ctx.controlCa = true;
  }
  const env = origin === "https" ? ["-e", "NODE_EXTRA_CA_CERTS=/tmp/stall-control-ca.pem"] : [];
  const at = now();
  try {
    const { stdout } = await execFileAsync("docker", ["exec", ...env, target.host.container, "node", "-e", script, target.origin], { timeout: 15_000 });
    const answer = JSON.parse(stdout.trim());
    const ok = answer.health.status === 200 && answer.health.fingerprint === fingerprint && answer.signed.status === 200 && answer.signed.signed && answer.signed.instance === instance && answer.signed.origin === target.origin;
    return { at, ok, ...answer };
  } catch (error) {
    return { at, ok: false, error: String(error.message).split("\n")[0] };
  }
}
