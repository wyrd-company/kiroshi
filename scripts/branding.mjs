// Finds every place the changed web app's source still says "T3 Code", so each one is reviewed
// as a factual reference to the T3 Code products Kiroshi runs with, and a new one in a later
// release cannot ship unnoticed. derivation/branding-review.json records the reviewed places.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const NAME = /T3 Code/u;
const SOURCE = /\.(?:ts|tsx|html|webmanifest|json)$/u;
const NOT_SHIPPED = /(?:\.test\.|\.browser\.|\.stories\.|\/__tests__\/|\/test\/|\/i18n\/translations\/|\.gen\.)/u;
const COMMENT = /^(?:\/\/|\/\*|\*|\{\s*\/\*)/u;

function walk(root, directory) {
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  return names
    .sort()
    .flatMap((name) => {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) return name === "node_modules" || name === "dist" ? [] : walk(root, path);
      return [relative(root, path).split("\\").join("/")];
    });
}

/**
 * Lists every line of the web app's shipped source and pages that names T3 Code, other than
 * comments: `{ file, text }` with the line trimmed. NOTICE.txt and Kiroshi's own files under
 * apps/web/src/kiroshi are left out: they are reviewed in this repository and name T3 Code on
 * purpose. Translation catalogs are left out too: they translate these source lines, and a
 * changed source line has no translation, so it shows in English.
 */
export function scanBranding(checkout) {
  const files = [
    "apps/web/index.html",
    "apps/web/epub-preview.html",
    ...walk(checkout, join(checkout, "apps/web/src")),
    ...walk(checkout, join(checkout, "apps/web/public")),
  ].filter((file) => SOURCE.test(file) && !NOT_SHIPPED.test(`/${file}`) && !file.endsWith("NOTICE.txt") && !file.startsWith("apps/web/src/kiroshi/"));
  const found = [];
  for (const file of [...new Set(files)]) {
    let text;
    try {
      text = readFileSync(join(checkout, file), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (NAME.test(trimmed) && !COMMENT.test(trimmed)) found.push({ file, text: trimmed });
    }
  }
  return found;
}

/**
 * The reviewed places that apply to one release. A place that only some releases contain lists
 * their tags in `releases`; a place without `releases` applies to every release.
 */
export function reviewedFor(occurrences, tag) {
  return occurrences.filter((entry) => entry.releases === undefined || entry.releases.includes(tag));
}

/**
 * Compares the places found with the reviewed list. `unreviewed` are new places, which need a
 * reason or a change; `stale` are reviewed places that are gone, which the list should drop.
 */
export function compareBranding(found, reviewed) {
  const key = (entry) => `${entry.file}\n${entry.text}`;
  const count = (list) => list.reduce((map, entry) => map.set(key(entry), (map.get(key(entry)) ?? 0) + 1), new Map());
  const have = count(found);
  const want = count(reviewed);
  const unreviewed = [];
  const stale = [];
  for (const [entry, times] of have) for (let index = want.get(entry) ?? 0; index < times; index += 1) unreviewed.push(entry);
  for (const [entry, times] of want) for (let index = have.get(entry) ?? 0; index < times; index += 1) stale.push(entry);
  const split = (entry) => ({ file: entry.split("\n")[0], text: entry.split("\n")[1] });
  return { unreviewed: unreviewed.map(split), stale: stale.map(split) };
}
