// Compares a derived build folder with the stock reference by file name and content, with the
// output hashes removed. A changed chunk renames every chunk that imports it, so comparing raw
// names would list most chunks; this lists only the files whose content differs.
//
// A changed chunk also shifts the minified names in every chunk that imports from it. Script
// files whose only differences are such names are listed apart, as `renamedOnly`. That is a
// heuristic: it compares the two token streams exactly, except that identifiers of up to three
// characters may be renamed one-to-one within the file. Strings, template text, numbers and
// regular expressions must match exactly, and a file it cannot read is counted as changed. A
// one-to-one rename can still change meaning, for example a different property name, so the
// source difference stays the record of what changed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// Rolldown names output files `<name>-<8-character hash>.<ext>`.
const HASHED_NAME = /(?<=[A-Za-z0-9_.])-[A-Za-z0-9_-]{8}(?=\.(?:m?js|css|wasm|png|glb|mp3|woff2?|ttf|pfb|bcmap|json|zst|svg|html|map)\b)/gu;
const TEXT_OUTPUT = /\.(?:m?js|css|html|json|webmanifest|txt)$/u;
const SCRIPT_OUTPUT = /\.m?js$/u;

/** Removes output hashes from file names and from the references between files. */
export const withoutHashes = (text) => text.replace(HASHED_NAME, "");

// Short names that are not minified bindings: keywords and short globals. They must match exactly.
const FIXED_NAMES = new Set(["as", "do", "if", "in", "of", "for", "get", "let", "new", "set", "try", "var", "NaN", "Map", "Set", "URL", "top"]);
const REGEX_AFTER_WORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

/**
 * Splits minified JavaScript into tokens: names, numbers, strings, template text, regular
 * expressions and single punctuation characters. Throws on text it cannot read, such as an
 * unterminated string, so the caller can treat the file as changed.
 */
export function tokenize(text) {
  const tokens = [];
  const templates = []; // open `${` depths, innermost last
  let index = 0;
  const fail = (what) => {
    throw new Error(`cannot read ${what} at ${index}`);
  };
  const readTemplate = () => {
    // index is just past a backtick or the closing brace of a substitution.
    let value = "";
    for (;;) {
      if (index >= text.length) fail("template");
      const char = text[index];
      if (char === "\\") {
        value += text.slice(index, index + 2);
        index += 2;
      } else if (char === "`") {
        index += 1;
        tokens.push({ type: "template", value });
        return;
      } else if (char === "$" && text[index + 1] === "{") {
        index += 2;
        tokens.push({ type: "template", value: `${value}\${` });
        templates.push(0);
        return;
      } else {
        value += char;
        index += 1;
      }
    }
  };
  const regexAllowed = () => {
    const previous = tokens.at(-1);
    if (!previous) return true;
    if (previous.type === "name") return REGEX_AFTER_WORD.has(previous.value);
    if (previous.type === "punct") return !")]}".includes(previous.value);
    return previous.type === "template" && previous.value.endsWith("${");
  };
  while (index < text.length) {
    const char = text[index];
    if (/\s/u.test(char)) {
      index += 1;
    } else if (char === "/" && text[index + 1] === "/") {
      const end = text.indexOf("\n", index);
      index = end === -1 ? text.length : end + 1;
    } else if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      if (end === -1) fail("comment");
      index = end + 2;
    } else if (char === '"' || char === "'") {
      let end = index + 1;
      while (end < text.length && text[end] !== char) {
        if (text[end] === "\\") end += 1;
        else if (text[end] === "\n") fail("string");
        end += 1;
      }
      if (end >= text.length) fail("string");
      tokens.push({ type: "string", value: text.slice(index, end + 1) });
      index = end + 1;
    } else if (char === "`") {
      index += 1;
      readTemplate();
    } else if (char === "}" && templates.length > 0 && templates.at(-1) === 0) {
      templates.pop();
      index += 1;
      readTemplate();
    } else if (/[A-Za-z_$\u0080-\uffff]/u.test(char)) {
      const name = /^[\w$\u0080-\uffff]+/u.exec(text.slice(index, index + 256))[0];
      tokens.push({ type: "name", value: name });
      index += name.length;
    } else if (/[0-9]/u.test(char) || (char === "." && /[0-9]/u.test(text[index + 1] ?? ""))) {
      const number = /^(?:0[xXoObB][\da-fA-F_]+n?|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?n?|\.\d[\d_]*(?:[eE][+-]?\d+)?)/u.exec(text.slice(index, index + 64))?.[0];
      if (!number) fail("number");
      tokens.push({ type: "number", value: number });
      index += number.length;
    } else if (char === "/" && regexAllowed()) {
      let end = index + 1;
      let inClass = false;
      while (end < text.length && (inClass || text[end] !== "/")) {
        if (text[end] === "\\") end += 1;
        else if (text[end] === "[") inClass = true;
        else if (text[end] === "]") inClass = false;
        else if (text[end] === "\n") fail("regular expression");
        end += 1;
      }
      if (end >= text.length) fail("regular expression");
      end += 1;
      while (end < text.length && /[a-z]/u.test(text[end])) end += 1;
      tokens.push({ type: "regex", value: text.slice(index, end) });
      index = end;
    } else {
      if (char === "{" && templates.length > 0) templates[templates.length - 1] += 1;
      if (char === "}" && templates.length > 0) templates[templates.length - 1] -= 1;
      tokens.push({ type: "punct", value: char });
      index += 1;
    }
  }
  if (templates.length > 0) fail("template substitution");
  return tokens;
}

const renamable = (token) => token.type === "name" && token.value.length <= 3 && !FIXED_NAMES.has(token.value);

/**
 * True when two scripts are the same token for token, apart from short names renamed one-to-one
 * within the file. False when either cannot be read.
 */
export function differsOnlyInMinifiedNames(a, b) {
  let left;
  let right;
  try {
    left = tokenize(a);
    right = tokenize(b);
  } catch {
    return false;
  }
  if (left.length !== right.length) return false;
  const forward = new Map();
  const backward = new Map();
  for (let index = 0; index < left.length; index += 1) {
    const x = left[index];
    const y = right[index];
    if (x.type === y.type && x.value === y.value && !renamable(x)) continue;
    if (!renamable(x) || !renamable(y)) return false;
    if ((forward.has(x.value) && forward.get(x.value) !== y.value) || (backward.has(y.value) && backward.get(y.value) !== x.value)) return false;
    forward.set(x.value, y.value);
    backward.set(y.value, x.value);
  }
  return true;
}

/** Reads every file of a build folder, by its name with output hashes removed. */
export function normalizedTree(dist, listing) {
  const groups = new Map();
  for (const line of listing.trim().split("\n").filter(Boolean)) {
    const path = line.slice(66);
    if (path.endsWith(".map")) continue;
    const entry = { path, digest: line.slice(0, 64), text: null };
    if (TEXT_OUTPUT.test(path)) {
      entry.text = withoutHashes(readFileSync(join(dist, path), "utf8"));
      entry.digest = sha256(entry.text);
    }
    const name = withoutHashes(path);
    groups.set(name, [...(groups.get(name) ?? []), entry].sort((a, b) => (a.digest < b.digest ? -1 : 1)));
  }
  return groups;
}

/**
 * Compares two build folders by name and content, ignoring the output hashes in names and
 * references. Source maps are left out. `renamedOnly` lists scripts that the heuristic above
 * finds differ only in minified names; `changed` lists every other difference.
 */
export function compareTrees(stockDist, stockListing, derivedDist, derivedListing) {
  const stock = normalizedTree(stockDist, stockListing);
  const derived = normalizedTree(derivedDist, derivedListing);
  const names = [...derived.keys()].filter((name) => stock.has(name)).sort();
  const sameDigests = (a, b) => a.length === b.length && a.every((entry, index) => entry.digest === b[index].digest);
  // Several files can share a name once hashes are removed; each must pair with one of the others.
  const renamedOnly = (a, b) => {
    if (a.length !== b.length || !a.every((entry) => SCRIPT_OUTPUT.test(entry.path))) return false;
    const unmatched = [...b];
    return a.every((entry) => {
      const match = unmatched.findIndex((other) => other.digest === entry.digest || differsOnlyInMinifiedNames(entry.text, other.text));
      if (match === -1) return false;
      unmatched.splice(match, 1);
      return true;
    });
  };
  const count = (groups) => [...groups.values()].reduce((total, list) => total + list.length, 0);
  const differing = names.filter((name) => !sameDigests(stock.get(name), derived.get(name)));
  const renamed = differing.filter((name) => renamedOnly(stock.get(name), derived.get(name)));
  return {
    stockFiles: count(stock),
    derivedFiles: count(derived),
    onlyStock: [...stock.keys()].filter((name) => !derived.has(name)).sort(),
    onlyDerived: [...derived.keys()].filter((name) => !stock.has(name)).sort(),
    changed: differing.filter((name) => !renamed.includes(name)),
    renamedOnly: renamed,
    unchanged: names.length - differing.length,
  };
}
