// The builds a service serves, kept in its persistent state.
//
// Starting the service with a build copies that build into `<state>/builds/<id>/`, where `<id>` is
// the SHA-256 of its file listing, and serves the copy, so files that change under the source
// folder never reach a window. `<state>/builds/current.json` names the active build and the
// known-good build: when a start activates a different build, the build it replaces becomes the
// known-good build, which `--rollback` re-activates. A copy whose files no longer match its id
// stops the start. See the release routine's promotion and rollback sections.
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const BUILDS = "builds";
const CURRENT = "current.json";
const BUILD_ID = /^[0-9a-f]{64}$/u;

/** Every regular file below `root`, sorted, as `sha256  path` lines. Symbolic links are refused. */
export function listing(root) {
  const lines = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) throw new Error(`${path} is a symbolic link. A build must hold only files and folders.`);
      if (info.isDirectory()) walk(path);
      else if (info.isFile()) lines.push(`${createHash("sha256").update(readFileSync(path)).digest("hex")}  ${relative(root, path).split(sep).join("/")}`);
    }
  };
  walk(root);
  lines.sort((a, b) => (a.slice(66) < b.slice(66) ? -1 : 1));
  return `${lines.join("\n")}\n`;
}

export const buildId = (text) => createHash("sha256").update(text).digest("hex");

function checkBuildFolder(dist) {
  if (!existsSync(join(dist, "index.html"))) throw new Error(`${dist} has no index.html at its root. Pass the build folder, such as source/apps/web/dist.`);
  if (existsSync(join(dist, "plugins")) || existsSync(join(dist, "kiroshi-config.json"))) {
    throw new Error(`${dist} uses a path the service reserves: plugins/ or kiroshi-config.json.`);
  }
}

const readCurrent = (state) => {
  const file = join(state, BUILDS, CURRENT);
  if (!existsSync(file)) return { active: null, knownGood: null, bundledVersion: null };
  const value = JSON.parse(readFileSync(file, "utf8"));
  for (const name of ["active", "knownGood"]) {
    if (value[name] !== null && !BUILD_ID.test(value[name] ?? "")) throw new Error(`${file} names an invalid ${name} build.`);
  }
  return {
    active: value.active,
    knownGood: value.knownGood,
    bundledVersion: typeof value.bundledVersion === "string" ? value.bundledVersion : null,
  };
};

const writeCurrent = (state, current) => {
  const file = join(state, BUILDS, CURRENT);
  const temporary = `${file}.${randomBytes(4).toString("hex")}`;
  writeFileSync(temporary, `${JSON.stringify({ ...current, changedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
};

/** Verifies a retained build against its id. Returns its folder and file count. */
export function verifiedBuild(state, id) {
  const folder = join(state, BUILDS, id);
  if (!existsSync(folder)) throw new Error(`Build ${id} is not in ${join(state, BUILDS)}.`);
  const text = listing(folder);
  const actual = buildId(text);
  if (actual !== id) throw new Error(`The retained build ${id} has changed on disk (its files now hash to ${actual}). Restore the state from a backup or start with --build again.`);
  return { folder, files: text.split("\n").filter(Boolean).length };
}

function retain(state, dist) {
  checkBuildFolder(dist);
  const text = listing(dist);
  const id = buildId(text);
  const folder = join(state, BUILDS, id);
  if (!existsSync(folder)) {
    const temporary = join(state, BUILDS, `.incoming-${randomBytes(6).toString("hex")}`);
    cpSync(dist, temporary, { recursive: true, verbatimSymlinks: true });
    const copied = buildId(listing(temporary));
    if (copied !== id) {
      rmSync(temporary, { recursive: true, force: true });
      throw new Error(`${dist} changed while it was copied. Start again once the build is complete.`);
    }
    renameSync(temporary, folder);
  }
  return id;
}

/**
 * Chooses and verifies the build to serve, without changing which build the state names as
 * active or known-good. `build` stages a build folder in the state; `rollback` picks the
 * known-good build; with neither, the active build serves again. Returns the chosen build's id,
 * folder and file count, the known-good id it would leave, the change, and `activate()`, which
 * records the change and keeps only those two builds. The service calls `activate()` only once it
 * listens, so a start that fails, such as on a port still in use, leaves the active and known-good
 * builds and their folders as they were.
 */
export function selectBuild(state, { build, rollback = false, bundledBuild = null }) {
  if (build && rollback) throw new Error("Pass either --build or --rollback, not both.");
  mkdirSync(join(state, BUILDS), { recursive: true, mode: 0o700 });
  const before = readCurrent(state);
  let next = before;
  let change = null;
  const effectiveBuild =
    build ??
    (!rollback && bundledBuild && (!before.active || before.bundledVersion !== bundledBuild.version)
      ? bundledBuild.distDir
      : null);
  const nextBundledVersion = build ? before.bundledVersion : effectiveBuild && bundledBuild ? bundledBuild.version : before.bundledVersion;
  if (effectiveBuild) {
    const id = retain(state, effectiveBuild);
    if (id !== before.active) {
      change = { kind: "activate", from: before.active, to: id };
      next = { active: id, knownGood: before.active ?? before.knownGood, bundledVersion: nextBundledVersion };
    } else if (nextBundledVersion !== before.bundledVersion) {
      change = { kind: "activate", from: before.active, to: id };
      next = { active: before.active, knownGood: before.knownGood, bundledVersion: nextBundledVersion };
    }
  } else if (rollback) {
    if (!before.knownGood) throw new Error("There is no known-good build to roll back to.");
    change = { kind: "rollback", from: before.active, to: before.knownGood };
    next = { active: before.knownGood, knownGood: before.active, bundledVersion: before.bundledVersion };
  } else if (!before.active) {
    throw new Error("No build has been installed. Start the service with --build <folder> first.");
  }
  const { folder, files } = verifiedBuild(state, next.active);
  if (next.knownGood) verifiedBuild(state, next.knownGood);
  const activate = () => {
    if (change) {
      // Another start may have changed the state since this one read it; refuse to overwrite it.
      const now = readCurrent(state);
      if (now.active !== before.active || now.knownGood !== before.knownGood) {
        throw new Error(`${join(state, BUILDS, CURRENT)} changed while this start was waiting to listen. Start again.`);
      }
      writeCurrent(state, next);
    }
    // Keep only the active and known-good builds.
    for (const name of readdirSync(join(state, BUILDS))) {
      if (name !== CURRENT && name !== next.active && name !== next.knownGood && !name.startsWith(".incoming-")) rmSync(join(state, BUILDS, name), { recursive: true, force: true });
    }
    return { active: next.active, knownGood: next.knownGood };
  };
  return { id: next.active, folder, files, knownGood: next.knownGood, change, activate };
}
