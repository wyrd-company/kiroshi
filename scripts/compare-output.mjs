// Compares a derived build folder with the stock reference by file name and content, with the
// output hashes removed. A changed chunk renames every chunk that imports it, so comparing raw
// names would list most chunks; this lists only the files whose content differs, and separates
// chunks whose only differences are minified names, which shift in every chunk that imports from a
// changed chunk.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// Rolldown names output files `<name>-<8-character hash>.<ext>`.
const HASHED_NAME = /(?<=[A-Za-z0-9_.])-[A-Za-z0-9_-]{8}(?=\.(?:m?js|css|wasm|png|glb|mp3|woff2?|ttf|pfb|bcmap|json|zst|svg|html|map)\b)/gu;
const TEXT_OUTPUT = /\.(?:m?js|css|html|json|webmanifest|txt)$/u;
// Minified identifiers: up to three characters, such as the `Dt` in `import{H as Dt}from"./x.js"`.
const MINIFIED_NAME = /(?<![A-Za-z0-9_$])[A-Za-z_$][A-Za-z0-9_$]{0,2}(?![A-Za-z0-9_$])/gu;

/** Removes output hashes from file names and from the references between files. */
export const withoutHashes = (text) => text.replace(HASHED_NAME, "");

/** Digests every file of a build folder by its name and content, with output hashes removed. */
export function normalizedTree(dist, listing) {
  const groups = new Map();
  for (const line of listing.trim().split("\n").filter(Boolean)) {
    const path = line.slice(66);
    if (path.endsWith(".map")) continue;
    let digest = line.slice(0, 64);
    let body = digest;
    if (TEXT_OUTPUT.test(path)) {
      const text = withoutHashes(readFileSync(join(dist, path), "utf8"));
      digest = sha256(text);
      body = sha256(text.replace(MINIFIED_NAME, "_"));
    }
    const name = withoutHashes(path);
    groups.set(name, [...(groups.get(name) ?? []), { digest, body }].sort((a, b) => (a.digest < b.digest ? -1 : 1)));
  }
  return groups;
}

/**
 * Compares two build folders by name and content, ignoring the output hashes in names and
 * references. Source maps are left out. `renamedOnly` lists files whose only differences are
 * minified names of up to three characters; `changed` lists every other difference.
 */
export function compareTrees(stockDist, stockListing, derivedDist, derivedListing) {
  const stock = normalizedTree(stockDist, stockListing);
  const derived = normalizedTree(derivedDist, derivedListing);
  const same = (a, b, key) => a.length === b.length && a.map((entry) => entry[key]).sort().every((value, index) => value === b.map((entry) => entry[key]).sort()[index]);
  const names = [...derived.keys()].filter((name) => stock.has(name)).sort();
  const count = (groups) => [...groups.values()].reduce((total, list) => total + list.length, 0);
  return {
    stockFiles: count(stock),
    derivedFiles: count(derived),
    onlyStock: [...stock.keys()].filter((name) => !derived.has(name)).sort(),
    onlyDerived: [...derived.keys()].filter((name) => !stock.has(name)).sort(),
    changed: names.filter((name) => !same(stock.get(name), derived.get(name), "body")),
    renamedOnly: names.filter((name) => same(stock.get(name), derived.get(name), "body") && !same(stock.get(name), derived.get(name), "digest")),
    unchanged: names.filter((name) => same(stock.get(name), derived.get(name), "digest")).length,
  };
}
