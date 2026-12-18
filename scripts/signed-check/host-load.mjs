// The host load sampler: while a timed part of the signed check runs, it records every 200 ms
// how busy the whole host was and how much of that CPU the check's own processes used, so that
// timing-validity.mjs can tell load from outside the check. This workspace's container reads
// /proc/stat and /proc/pressure/cpu for the whole host and sees every process of this workspace,
// including those in the check's containers, so the rest of the host's busy time is CPU the check
// did not use. See README.md in this folder.
//
// The check's own CPU is, conservatively, every process that might be the check's, so that the
// check can never make its own measurement invalid:
// - every process in one of the run's containers, by its cgroup;
// - the harness and every process descended from it, which includes this sampler;
// - Docker's daemon, containerd, its shims, its proxies and runc, which serve the check's
//   containers whoever else uses them.
// A process's CPU includes what its reaped children used. Processes that exit between two
// readings and are never reaped by a process the check owns are missed, which can only
// overstate the load outside the check, never understate it.
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";

/** The sampler, run with `node -e` as a child of the harness: `node -e HOST_LOAD_SAMPLER <file>`. */
export const HOST_LOAD_SAMPLER = `
const fs = require("node:fs");
const out = process.argv[1];
const harness = process.ppid;
const DOCKER = /^(dockerd|containerd|containerd-shim.*|docker-proxy|runc|docker-init)$/;
const groups = new Map();
const read = () => {
  const cpu = fs.readFileSync("/proc/stat", "utf8").split("\\n")[0].trim().split(/\\s+/).slice(1, 9).map(Number);
  const total = (text) => Number(/some [^\\n]*total=(\\d+)/.exec(text)?.[1] ?? Number.NaN);
  let pressure = Number.NaN;
  let workspace = Number.NaN;
  try { pressure = total(fs.readFileSync("/proc/pressure/cpu", "utf8")); } catch {}
  try { workspace = total(fs.readFileSync("/sys/fs/cgroup/cpu.pressure", "utf8")); } catch {}
  const procs = new Map();
  for (const pid of fs.readdirSync("/proc").filter((name) => /^\\d+$/.test(name))) {
    try {
      const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const close = stat.lastIndexOf(")");
      const fields = stat.slice(close + 2).split(" ");
      procs.set(pid, { comm: stat.slice(stat.indexOf("(") + 1, close), ppid: fields[1], started: fields[19], ticks: Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14]) });
    } catch {}
  }
  return { t: Date.now(), cpu, pressure, workspace, procs };
};
// A process's group, decided when it is first seen: its container, the harness, Docker, or a
// label of its program and first argument.
const group = (pid, procs) => {
  const key = pid + ":" + procs.get(pid).started;
  if (groups.has(key)) return groups.get(key);
  let value = "other";
  try {
    const container = /\\/docker\\/([0-9a-f]{12})/.exec(fs.readFileSync("/proc/" + pid + "/cgroup", "utf8"))?.[1];
    let ancestor = pid;
    for (let depth = 0; depth < 64 && ancestor && ancestor !== "0" && String(ancestor) !== String(harness); depth += 1) ancestor = procs.get(ancestor)?.ppid;
    if (container) value = "container:" + container;
    else if (String(ancestor) === String(harness)) value = "harness";
    else if (DOCKER.test(procs.get(pid).comm)) value = "docker";
    else {
      const args = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\\0").filter(Boolean);
      value = (args[0] ?? procs.get(pid).comm).split("/").at(-1) + (args[1] ? " " + args[1].split("/").at(-1) : "");
    }
  } catch {}
  groups.set(key, value);
  return value;
};
let previous = read();
setInterval(() => {
  // It ends with the harness that started it.
  try { process.kill(harness, 0); } catch { process.exit(0); }
  const now = read();
  const delta = now.cpu.map((value, index) => value - previous.cpu[index]);
  const [user, nice, system, idle, iowait, irq, softirq, steal] = delta;
  const cpuMs = {};
  for (const [pid, proc] of now.procs) {
    const before = previous.procs.get(pid);
    const used = before && before.started === proc.started ? proc.ticks - before.ticks : proc.ticks;
    if (used > 0) {
      const name = group(pid, now.procs);
      cpuMs[name] = (cpuMs[name] ?? 0) + used * 10;
    }
  }
  const capacityMs = 10 * (user + nice + system + idle + iowait + irq + softirq + steal);
  const busyMs = 10 * (user + nice + system + irq + softirq + steal);
  fs.appendFileSync(out, JSON.stringify({ from: previous.t, to: now.t, capacityMs, busyMs, irqMs: 10 * (irq + softirq), stealMs: 10 * steal, pressureMs: (now.pressure - previous.pressure) / 1000, workspacePressureMs: (now.workspace - previous.workspace) / 1000, hostBusyPct: Math.round(1000 * busyMs / Math.max(1, capacityMs)) / 10, cpuPressureMs: (now.pressure - previous.pressure) / 1000, groupsCpuMs: cpuMs }) + "\\n");
  previous = now;
}, 200);
`;

/**
 * A sampler row with the check's CPU separated out: its containers (whose ids `isCheckContainer`
 * accepts), the harness and Docker. The other groups' names stay in the sampler's file only.
 */
export function classifyRow(raw, isCheckContainer) {
  const check = { containers: 0, harness: 0, docker: 0 };
  for (const [name, ms] of Object.entries(raw.groupsCpuMs ?? {})) {
    if (name === "harness") check.harness += ms;
    else if (name === "docker") check.docker += ms;
    else if (name.startsWith("container:") && isCheckContainer(name.slice("container:".length))) check.containers += ms;
  }
  return { from: raw.from, to: raw.to, capacityMs: raw.capacityMs, busyMs: raw.busyMs, irqMs: raw.irqMs, stealMs: raw.stealMs, pressureMs: raw.pressureMs, workspacePressureMs: raw.workspacePressureMs, checkMs: check.containers + check.harness + check.docker, check };
}

/**
 * A sampler row for diagnostics that get published: the check's containers by name, the harness
 * and Docker, and everything else summed as "outside the check", so no other process is named.
 */
export function diagnosticRow(raw, containerName) {
  const groupsCpuMs = {};
  for (const [name, ms] of Object.entries(raw.groupsCpuMs ?? {})) {
    const container = name.startsWith("container:") ? containerName(name.slice("container:".length)) : null;
    const label = name === "harness" || name === "docker" ? name : container ? `container ${container}` : "outside the check";
    groupsCpuMs[label] = (groupsCpuMs[label] ?? 0) + ms;
  }
  return { from: raw.from, to: raw.to, hostBusyPct: raw.hostBusyPct, cpuPressureMs: raw.cpuPressureMs, groupsCpuMs };
}

/** The host's CPUs, as /proc/stat counts them in the capacity the sampler records. */
const hostCores = () => readFileSync("/proc/stat", "utf8").split("\n").filter((line) => /^cpu\d+ /u.test(line)).length;

/** The ids, first twelve characters, and names of the containers whose names start with `prefix-`. */
const containersOf = (prefix) =>
  Object.fromEntries(
    execFileSync("docker", ["ps", "-a", "--no-trunc", "--filter", `name=^${prefix}-`, "--format", "{{.ID}} {{.Names}}"], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, 12), line.split(" ")[1]]),
  );

/** One sampler for one timed stretch of the check: start it, read its rows as it goes, stop it. */
export class HostLoad {
  constructor({ file, prefix, cores = hostCores() }) {
    Object.assign(this, { file, prefix, cores, raw: [], offset: 0, rest: "", containers: {}, classified: [], classifiedWith: "" });
  }

  start() {
    const child = spawn(process.execPath, ["-e", HOST_LOAD_SAMPLER, this.file], { detached: true, stdio: "ignore" });
    child.unref();
    this.pid = child.pid;
    this.startedAt = Date.now();
    return this;
  }

  read() {
    let text = "";
    try {
      const buffer = readFileSync(this.file);
      text = buffer.subarray(this.offset).toString("utf8");
      this.offset = buffer.length;
    } catch {
      return this.raw;
    }
    const lines = (this.rest + text).split("\n");
    this.rest = lines.pop();
    for (const line of lines.filter(Boolean)) this.raw.push(JSON.parse(line));
    return this.raw;
  }

  /** The run's containers, looked up again when a row names a container not yet known. */
  isCheckContainer(id) {
    if (!(id in this.containers)) {
      try {
        Object.assign(this.containers, containersOf(this.prefix));
      } catch {}
      if (!(id in this.containers)) this.containers[id] = null;
    }
    return this.containers[id] !== null;
  }

  /** What timing-validity.mjs reads: the sampler, the host's cores, the check's containers and the rows. */
  record() {
    const raw = this.read();
    // Rows already classified keep their class until a container is looked up anew.
    for (let index = this.classified.length; index < raw.length; index += 1) this.classified.push(classifyRow(raw[index], (id) => this.isCheckContainer(id)));
    const known = JSON.stringify(this.containers);
    if (known !== this.classifiedWith) {
      this.classified = raw.map((row) => classifyRow(row, (id) => this.isCheckContainer(id)));
      this.classifiedWith = JSON.stringify(this.containers);
    }
    const rows = this.classified;
    return { sampler: "host-load 1", cores: this.cores, harnessPid: process.pid, checkContainers: Object.entries(this.containers).filter(([, name]) => name !== null).map(([id, name]) => ({ id, name })), rows };
  }

  /** The rows for published diagnostics; see `diagnosticRow`. */
  diagnosticRows() {
    return this.read().map((raw) => diagnosticRow(raw, (id) => (this.isCheckContainer(id) ? this.containers[id] : null)));
  }

  /** Waits, up to `timeoutMs`, until the rows reach moment `t`. */
  async coverUntil(t, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while ((this.read().at(-1)?.to ?? 0) < t && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  }

  stop() {
    try {
      process.kill(this.pid);
    } catch {}
    return this.record();
  }
}
