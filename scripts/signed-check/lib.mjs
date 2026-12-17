// Shared pieces of the signed Desktop check: the containers, the service processes, Desktop and its
// window, and the work a window holds. See README.md in this folder.
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const now = () => new Date().toISOString();

export class CheckFailure extends Error {}
export const expect = (condition, message) => {
  if (!condition) throw new CheckFailure(message);
};

export function run(command, args, extra = {}) {
  return execFileSync(command, args, { encoding: "utf8", stdio: [extra.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, ...extra }).trim();
}

// Paths a build reads from the Kiroshi repository. A build at another revision with the same trees
// for these paths has the same inputs as one at the checked revision.
export const BUILD_INPUTS = ["derivation", "packages/frontend-extensions", "release-inputs", "scripts/kiroshi-build.mjs", "scripts/change-set.mjs", "scripts/stock-reference.mjs", "scripts/release-input.mjs", "scripts/upstream-build.mjs", "scripts/identity.mjs", "scripts/retention.mjs", "scripts/branding.mjs", "scripts/compare-output.mjs", "packages/service/src/protocol.mjs"];

/** Runs git in the checkout at `root`, without any GIT_ variable of the caller's environment. */
export const gitIn = (root, ...args) => run("git", ["-C", root, ...args], { env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))) });

/** The object id of each build input at `revision` in the checkout at `root`. */
export const buildInputTrees = (root, revision) => Object.fromEntries(BUILD_INPUTS.map((path) => [path, gitIn(root, "rev-parse", `${revision}:${path}`)]));

/** Waits until `predicate` returns a truthy value and returns it, or throws `message`. */
export async function waitFor(predicate, message, timeout = 30_000, interval = 250) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await predicate();
      if (last) return last;
    } catch {}
    await sleep(interval);
  }
  throw new CheckFailure(message);
}

/**
 * The run's containers. `desktop` runs Desktop on its own display and profile; `loop` shares its
 * network namespace and runs loopback service processes; `lan` is another host on the run's
 * network, reached as kiroshi.lan, and runs the private HTTPS service processes.
 */
export class Environment {
  constructor({ prefix, evidence }) {
    this.prefix = prefix;
    this.evidence = evidence;
    this.names = { network: `${prefix}-net`, desktop: `${prefix}-desktop`, loop: `${prefix}-svc-loop`, lan: `${prefix}-svc-lan` };
    this.actions = join(evidence, "actions.jsonl");
  }

  log(action, fields = {}) {
    const entry = { at: now(), action, ...fields };
    appendFileSync(this.actions, `${JSON.stringify(entry)}\n`);
    process.stderr.write(`   ${entry.at.slice(11, 23)} ${action}${fields.detail ? ` ${fields.detail}` : ""}\n`);
    return entry;
  }

  exec(container, script, extra = {}) {
    return run("docker", ["exec", "-i", container, "bash", "-c", script], extra);
  }

  desktopShell(script, extra) {
    return this.exec(this.names.desktop, `export DISPLAY=:99; . /tmp/session.env 2>/dev/null; ${script}`, extra);
  }

  /** A screenshot of the whole virtual display, as the user sees it. */
  screenshot(name) {
    const png = execFileSync("docker", ["exec", this.names.desktop, "bash", "-c", "DISPLAY=:99 import -window root png:-"], { maxBuffer: 64 * 1024 * 1024 });
    writeFileSync(join(this.evidence, "shots", `${name}.png`), png);
    return `shots/${name}.png`;
  }

  /** Raw RGB pixels of a screen region, for the visible-content check. */
  region(x, y, width, height) {
    return execFileSync("docker", ["exec", this.names.desktop, "bash", "-c", `DISPLAY=:99 import -window root -crop ${width}x${height}+${x}+${y} rgb:-`], { maxBuffer: 64 * 1024 * 1024 });
  }

  xdo(args) {
    return this.desktopShell(`W=$(xdotool search --onlyvisible --classname "com.t3tools.t3code" | head -1); xdotool windowactivate --sync $W >/dev/null 2>&1; xdotool windowfocus --sync $W >/dev/null 2>&1; ${args}`);
  }

  backendThreads() {
    const text = this.desktopShell("/opt/t3-server/t3 thread list --project /home/t3/project --json 2>/dev/null || echo '[]'");
    try {
      return JSON.parse(text);
    } catch {
      return [];
    }
  }
}

/** One service host: a container in which service processes start and stop. */
export class ServiceHost {
  constructor(environment, { container, origin, listen, controlBase, tls = null, label }) {
    Object.assign(this, { environment, container, origin, listen, controlBase, tls, label });
    this.processes = 0;
    this.current = null;
  }

  /**
   * Starts a service process. `state` is the state folder inside the container. Returns its name;
   * the process's log is /logs/<name>.log and its pid /logs/<name>.pid.
   */
  start({ state = "/state", build = null, rollback = false, holdListen = false, extra = [] } = {}) {
    this.processes += 1;
    const name = `${this.label}-${String(this.processes).padStart(2, "0")}`;
    const control = this.controlBase + this.processes;
    const args = [...this.serveArgs({ state, build, rollback }), "--staging-control", `127.0.0.1:${control}`];
    if (holdListen) args.push("--hold-listen");
    args.push(...extra);
    const quoted = args.map((arg) => `'${arg}'`).join(" ");
    run("docker", ["exec", "-d", this.container, "sh", "-c", `echo $$ > /logs/${name}.pid; exec node /service/bin/kiroshi-service.mjs ${quoted} >> /logs/${name}.log 2>&1`]);
    const process = { name, control, args, startedAt: now() };
    this.environment.log("service-start", { host: this.label, name, args, detail: `${this.label} ${name}${build ? ` build ${build}` : ""}${rollback ? " rollback" : ""}${holdListen ? " held" : ""}` });
    return process;
  }

  serveArgs({ state = "/state", build = null, rollback = false }) {
    const args = ["serve", "--state", state, "--origin", this.origin, "--listen", this.listen, "--plugin-bundles", "/plugins"];
    if (build) args.push("--build", build);
    if (rollback) args.push("--rollback");
    if (this.tls) args.push("--tls-cert", "/tls/cert.pem", "--tls-key", "/tls/key.pem");
    return args;
  }

  /**
   * Runs `serve` as an operator does, without staging control, and waits for it to exit, as one
   * that cannot listen does. Returns its exit code and output.
   */
  serveOnce(options, timeout = 60) {
    const quoted = this.serveArgs(options).map((arg) => `'${arg}'`).join(" ");
    const output = run("docker", ["exec", this.container, "sh", "-c", `timeout ${timeout} node /service/bin/kiroshi-service.mjs ${quoted} 2>&1; echo "exit=$?"`]);
    const exit = Number(/exit=(\d+)\s*$/u.exec(output)?.[1] ?? Number.NaN);
    this.environment.log("service-run", { host: this.label, args: this.serveArgs(options), detail: `${this.label} serve ${JSON.stringify(options)} exited ${exit}` });
    return { exit, output: output.replace(/exit=\d+\s*$/u, "").trim() };
  }

  /** The state's record of the active and known-good builds, and the build folders it holds. */
  stateOf(state = "/state") {
    return { current: JSON.parse(run("docker", ["exec", this.container, "cat", `${state}/builds/current.json`])), folders: run("docker", ["exec", this.container, "ls", "-A", `${state}/builds`]).split("\n").filter(Boolean).sort() };
  }

  logOf(process) {
    return run("docker", ["exec", this.container, "cat", `/logs/${process.name}.log`]);
  }

  events(process) {
    return this.logOf(process)
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
  }

  async ready(process, event = "listening", timeout = 30_000) {
    return waitFor(() => this.events(process).find((entry) => entry.event === event), `${process.name} never logged ${event}: ${this.logOf(process).slice(-600)}`, timeout);
  }

  control(process, method, path) {
    // exitCode rather than exit(), which would cut a long answer off at the pipe's 64 KB buffer.
    const script = `fetch("http://127.0.0.1:${process.control}${path}", { method: "${method}" }).then(async (r) => { process.stdout.write(await r.text()); process.exitCode = r.ok ? 0 : 1; }, (e) => { process.stdout.write(JSON.stringify({ error: e.message })); process.exitCode = 1; })`;
    const text = run("docker", ["exec", this.container, "node", "-e", script]);
    this.environment.log("service-control", { host: this.label, name: process.name, method, path, detail: `${process.name} ${method} ${path}` });
    return JSON.parse(text || "null");
  }

  pid(process) {
    return run("docker", ["exec", this.container, "cat", `/logs/${process.name}.pid`]);
  }

  alive(process) {
    try {
      run("docker", ["exec", this.container, "sh", "-c", `kill -0 ${this.pid(process)}`]);
      return true;
    } catch {
      return false;
    }
  }

  /** Stops a process with SIGTERM, or SIGKILL as a crash does, and waits until it is gone. */
  async stop(process, signal = "TERM") {
    // kill is a shell builtin in the service image.
    run("docker", ["exec", this.container, "sh", "-c", `kill -${signal} ${this.pid(process)}`]);
    await waitFor(() => !this.alive(process), `${process.name} did not stop on SIG${signal}`, 15_000, 100);
    this.environment.log("service-stopped", { host: this.label, name: process.name, signal, detail: `${process.name} SIG${signal}` });
  }
}

/** Counts colours in raw RGB pixels. */
export function distinctColours(buffer) {
  const colours = new Set();
  for (let index = 0; index + 2 < buffer.length; index += 3) colours.add((buffer[index] << 16) | (buffer[index + 1] << 8) | buffer[index + 2]);
  return colours.size;
}
