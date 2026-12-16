// Loads, checks and applies the Kiroshi change set: every change Kiroshi makes to a clean
// checkout of an upstream release. See derivation/README.md for the format and how to
// maintain it.
//
// Each change has an `id` and a `purpose` and is one of these kinds:
//
//   edit       Replaces, or inserts text before or after, an anchor that must occur exactly
//              once in an upstream file.
//   replace    Replaces a whole upstream file whose SHA-256 must still be the recorded one.
//   add        Adds a file from the Kiroshi repository at a path upstream does not use.
//   copy-tree  Copies a directory of the Kiroshi repository to a path upstream does not use.
//   generate   Writes a file a named generator produces, at a path upstream does not use.
//
// A change that mounts an extension point also names `point` and `contractVersion`, which
// the frontend extension contract's `checkIntegration` checks.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { checkIntegration } from "../packages/frontend-extensions/src/index.ts";

export const CHANGE_SET_SCHEMA = 1;
export const KINDS = ["edit", "replace", "add", "copy-tree", "generate"];
export const PURPOSES = ["identity", "notice", "runtime", "retention", "extension-point"];
const EDIT_MODES = ["replace", "before", "after"];
const ID = /^[a-z0-9]+(?:[-/][a-z0-9]+)*$/;
const SHA256 = /^[0-9a-f]{64}$/;

export class ChangeSetError extends Error {}

/** An integration location that is missing, ambiguous or incompatible. */
export class IntegrationError extends Error {
  constructor(diagnostics) {
    super(diagnostics.map(formatDiagnostic).join("\n"));
    this.diagnostics = diagnostics;
  }
}

export function formatDiagnostic(diagnostic) {
  const where = [diagnostic.point ? `extension point ${diagnostic.point}` : null, diagnostic.file ? diagnostic.file : null].filter(Boolean).join(", ");
  return `${diagnostic.change}${where ? ` (${where})` : ""}: ${diagnostic.code}: ${diagnostic.message}`;
}

const isText = (value) => typeof value === "string" && value.length > 0;
// Upstream paths are relative, use forward slashes and never leave the checkout.
const isRelativePath = (value) => isText(value) && !value.startsWith("/") && !value.includes("\\") && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** Checks the change set's shape. Throws ChangeSetError naming every problem. */
export function validateChangeSet(changeSet, { generators = {} } = {}) {
  const problems = [];
  if (typeof changeSet !== "object" || changeSet === null) throw new ChangeSetError("The change set must be an object.");
  if (changeSet.schema !== CHANGE_SET_SCHEMA) problems.push(`schema must be ${CHANGE_SET_SCHEMA}`);
  if (!Array.isArray(changeSet.changes) || changeSet.changes.length === 0) problems.push("changes must be a non-empty array");
  const ids = new Set();
  const targets = new Map();
  for (const [index, change] of (Array.isArray(changeSet.changes) ? changeSet.changes : []).entries()) {
    const label = typeof change?.id === "string" ? change.id : `changes[${index}]`;
    const fail = (message) => problems.push(`${label}: ${message}`);
    if (typeof change !== "object" || change === null) {
      fail("must be an object");
      continue;
    }
    if (!ID.test(change.id ?? "")) fail("id must be lowercase words joined by - or /");
    else if (ids.has(change.id)) fail("id is used by another change");
    ids.add(change.id);
    if (!PURPOSES.includes(change.purpose)) fail(`purpose must be one of ${PURPOSES.join(", ")}`);
    if (!isText(change.reason)) fail("reason must say why the change exists");
    if (!KINDS.includes(change.kind)) {
      fail(`kind must be one of ${KINDS.join(", ")}`);
      continue;
    }
    const allowed = { edit: ["file", "anchor", "mode", "text"], replace: ["file", "sha256", "from"], add: ["to", "from"], "copy-tree": ["to", "from"], generate: ["to", "generator"] }[change.kind];
    for (const key of Object.keys(change)) {
      if (!["id", "purpose", "reason", "kind", "point", "contractVersion", ...allowed].includes(key)) fail(`${key} is not a member of a ${change.kind} change`);
    }
    if ((change.point === undefined) !== (change.contractVersion === undefined)) fail("point and contractVersion go together");
    if ((change.point !== undefined) !== (change.purpose === "extension-point")) fail("an extension-point change, and only one, names point and contractVersion");
    const target = change.file ?? change.to;
    if (!isRelativePath(target)) fail(`${change.file !== undefined ? "file" : "to"} must be a relative path inside the checkout`);
    if (change.kind !== "edit" && isRelativePath(target)) {
      if (targets.has(target)) fail(`${target} is already written by ${targets.get(target)}`);
      targets.set(target, change.id);
    }
    if (change.kind === "edit") {
      if (!isText(change.anchor)) fail("anchor must be non-empty text");
      if (!EDIT_MODES.includes(change.mode)) fail(`mode must be one of ${EDIT_MODES.join(", ")}`);
      if (typeof change.text !== "string" || (change.mode !== "replace" && change.text.length === 0)) fail("text must be the new text");
      if (change.mode === "replace" && change.text === change.anchor) fail("text must differ from the anchor");
    }
    if (change.kind === "replace" && !SHA256.test(change.sha256 ?? "")) fail("sha256 must be the upstream file's SHA-256 in lowercase hex");
    if (["replace", "add", "copy-tree"].includes(change.kind) && !isRelativePath(change.from)) fail("from must be a relative path in the Kiroshi repository");
    if (change.kind === "generate" && !Object.hasOwn(generators, change.generator)) fail(`generator must be one of ${Object.keys(generators).join(", ") || "the registered generators"}`);
  }
  if (problems.length > 0) throw new ChangeSetError(`The change set is invalid:\n- ${problems.join("\n- ")}`);
  return changeSet;
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

function countOccurrences(text, anchor) {
  let count = 0;
  for (let index = text.indexOf(anchor); index !== -1; index = text.indexOf(anchor, index + anchor.length)) count += 1;
  return count;
}

function listTree(root) {
  return readdirSync(root, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entry) => (entry.isDirectory() ? listTree(join(root, entry.name)).map((path) => `${entry.name}/${path}`) : entry.isFile() ? [entry.name] : []));
}

/**
 * Works out every file the change set writes, in order, without touching the checkout.
 * Returns the planned writes and every diagnostic: a missing or ambiguous anchor, a replaced
 * file that changed upstream, a target upstream already uses, or an extension point or
 * contract version the extension runtime does not support.
 */
export function planChangeSet(changeSet, { checkout, kiroshiRoot, generators = {}, context = {} }) {
  const diagnostics = [];
  const files = new Map(); // path -> { content: Buffer, changes: [id] }
  const results = [];
  const read = (path) => {
    if (files.has(path)) return files.get(path).content;
    const full = join(checkout, path);
    return existsSync(full) && statSync(full).isFile() ? readFileSync(full) : null;
  };
  const write = (path, content, change) => {
    const entry = files.get(path) ?? { content, changes: [] };
    entry.content = content;
    entry.changes.push(change.id);
    files.set(path, entry);
  };
  const occupied = (path) => files.has(path) || existsSync(join(checkout, path));

  for (const change of changeSet.changes) {
    const diagnose = (code, message, file = change.file ?? change.to) => {
      diagnostics.push({ change: change.id, ...(change.point ? { point: change.point } : {}), file, code, message });
      results.push({ id: change.id, kind: change.kind, purpose: change.purpose, file, result: "failed", code });
    };
    if (change.point !== undefined) {
      const integration = checkIntegration({ point: change.point, contractVersion: change.contractVersion });
      if (!integration.ok) {
        diagnose(integration.code, integration.message);
        continue;
      }
    }
    if (change.kind === "edit") {
      const current = read(change.file);
      if (current === null) {
        diagnose("missing-file", `${change.file} does not exist in this release.`);
        continue;
      }
      const text = current.toString("utf8");
      const count = countOccurrences(text, change.anchor);
      if (count !== 1) {
        diagnose(count === 0 ? "missing-anchor" : "ambiguous-anchor", count === 0 ? `the anchor ${JSON.stringify(change.anchor.split("\n")[0])} does not occur in ${change.file}.` : `the anchor ${JSON.stringify(change.anchor.split("\n")[0])} occurs ${count} times in ${change.file}; it must occur once.`);
        continue;
      }
      const replacement = change.mode === "replace" ? change.text : change.mode === "before" ? change.text + change.anchor : change.anchor + change.text;
      write(change.file, Buffer.from(text.replace(change.anchor, () => replacement), "utf8"), change);
      results.push({ id: change.id, kind: change.kind, purpose: change.purpose, file: change.file, result: "planned" });
    } else if (change.kind === "replace") {
      const current = read(change.file);
      if (current === null) {
        diagnose("missing-file", `${change.file} does not exist in this release.`);
        continue;
      }
      const actual = sha256(current);
      if (actual !== change.sha256) {
        diagnose("changed-file", `${change.file} has SHA-256 ${actual}, not the ${change.sha256} this replacement was made for. Review the upstream change and update the replacement and its SHA-256.`);
        continue;
      }
      write(change.file, readFileSync(join(kiroshiRoot, change.from)), change);
      results.push({ id: change.id, kind: change.kind, purpose: change.purpose, file: change.file, result: "planned", from: change.from });
    } else if (change.kind === "add" || change.kind === "generate") {
      if (occupied(change.to)) {
        diagnose("target-exists", `${change.to} already exists in this release, so adding it would overwrite upstream.`);
        continue;
      }
      const content = change.kind === "add" ? readFileSync(join(kiroshiRoot, change.from)) : Buffer.from(generators[change.generator](context));
      write(change.to, content, change);
      results.push({ id: change.id, kind: change.kind, purpose: change.purpose, file: change.to, result: "planned", ...(change.from ? { from: change.from } : { generator: change.generator }) });
    } else if (change.kind === "copy-tree") {
      const source = join(kiroshiRoot, change.from);
      if (!existsSync(source) || !statSync(source).isDirectory()) throw new ChangeSetError(`${change.id}: ${change.from} is not a directory in the Kiroshi repository.`);
      if (occupied(change.to) || [...files.keys()].some((path) => path.startsWith(`${change.to}/`))) {
        diagnose("target-exists", `${change.to} already exists in this release, so copying there would overwrite upstream.`);
        continue;
      }
      const copied = listTree(source);
      for (const path of copied) write(`${change.to}/${path}`, readFileSync(join(source, ...path.split("/"))), change);
      results.push({ id: change.id, kind: change.kind, purpose: change.purpose, file: change.to, result: "planned", from: change.from, files: copied.length });
    }
  }
  for (const problem of pathProblems(files, checkout)) {
    for (const id of problem.changes) {
      const change = changeSet.changes.find((entry) => entry.id === id);
      if (diagnostics.some((diagnostic) => diagnostic.change === id && diagnostic.code === problem.code && diagnostic.file === problem.file)) continue;
      diagnostics.push({ change: id, ...(change.point ? { point: change.point } : {}), file: problem.file, code: problem.code, message: problem.message });
      const result = results.find((entry) => entry.id === id);
      if (result) Object.assign(result, { result: "failed", code: problem.code });
    }
  }
  return { files, results, diagnostics };
}

const statOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

/**
 * Finds planned writes the file system would refuse or that would leave the checkout half
 * changed: a path beneath an existing file, symbolic link or other non-directory, a path that is
 * itself a directory, and a planned file that another planned path needs as a directory.
 */
function pathProblems(files, checkout) {
  const problems = [];
  const report = (file, changes, code, message) => {
    if (!problems.some((problem) => problem.file === file && problem.code === code)) problems.push({ file, changes, code, message });
  };
  for (const [path, entry] of files) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      const ancestor = parts.slice(0, index).join("/");
      if (files.has(ancestor)) {
        report(ancestor, [...new Set([...entry.changes, ...files.get(ancestor).changes])], "path-conflict", `${ancestor} is planned as a file and as the folder of ${path}.`);
        break;
      }
      const stat = statOrNull(join(checkout, ...ancestor.split("/")));
      if (stat === null) break;
      if (!stat.isDirectory()) {
        report(ancestor, entry.changes, "blocked-path", `${ancestor} is ${stat.isSymbolicLink() ? "a symbolic link" : "a file"} in this release, so ${path} cannot be written beneath it.`);
        break;
      }
    }
    const own = statOrNull(join(checkout, ...parts));
    if (own !== null && !own.isFile()) report(path, entry.changes, "blocked-path", `${path} is ${own.isDirectory() ? "a folder" : own.isSymbolicLink() ? "a symbolic link" : "not a regular file"} in this release, so it cannot be written as a file.`);
  }
  return problems;
}

/**
 * Puts back what `writePlan` changed, newest first: removes the folders it created, removes the
 * files it created and restores the files it replaced. A step that fails does not stop the rest.
 * A file that still holds its original bytes is left alone, so a target the write never changed,
 * such as a read-only one, is not written again. Returns `[{ path, code, message }]` for each step
 * that failed.
 */
export function undoWrites(undo) {
  const failures = [];
  for (const step of [...undo].reverse()) {
    const path = step.folder ?? step.file;
    try {
      if (step.folder) rmSync(step.folder, { recursive: true, force: true });
      else if (step.original === null) rmSync(step.file, { force: true });
      else if (!(existsSync(step.file) && readFileSync(step.file).equals(step.original))) writeFileSync(step.file, step.original);
    } catch (error) {
      failures.push({ path, code: error.code ?? error.name, message: error.message });
    }
  }
  return failures;
}

/**
 * Writes a plan into the checkout. Call only when the plan has no diagnostics. When a write fails
 * anyway, it undoes every earlier write with `undoWrites`, even past a step that cannot be undone,
 * and rethrows the write error itself. The steps it could not undo are on the error's
 * `undoFailures`; when that is empty the checkout is as it was.
 */
export function writePlan(plan, checkout) {
  if (plan.diagnostics.length > 0) throw new IntegrationError(plan.diagnostics);
  const undo = [];
  try {
    for (const [path, { content }] of [...plan.files.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const full = join(checkout, ...path.split("/"));
      let missing = dirname(full);
      while (!existsSync(dirname(missing)) && dirname(missing) !== missing) missing = dirname(missing);
      if (!existsSync(dirname(full))) undo.push({ folder: missing });
      mkdirSync(dirname(full), { recursive: true });
      undo.push({ file: full, original: existsSync(full) ? readFileSync(full) : null });
      writeFileSync(full, content);
    }
  } catch (error) {
    // The write error is the one to report, so it is rethrown as it is, with what could not be
    // put back attached as `undoFailures`.
    error.undoFailures = undoWrites(undo);
    throw error;
  }
  for (const result of plan.results) result.result = "applied";
}
