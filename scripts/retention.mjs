// Reads a build's Vite manifest to list what Kiroshi retains after first render and what the web
// app still fetches at use. scripts/kiroshi-build.mjs writes the retained list into index.html
// and the inventory into the build report. See derivation/README.md.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const BUILD_DATA_MARKER = '<script type="application/json" id="kiroshi-build">{}</script>';
const JS = /\.m?js$/u;

const KINDS = [
  [/\.(?:m?js)$/u, "worker or script"],
  [/\.wasm$/u, "WebAssembly"],
  [/\.glb$/u, "3D model"],
  [/\.(?:woff2?|ttf|otf|pfb)$/u, "font"],
  [/\.ttf-[^.]+\.zst$|\.zst$/u, "compressed font"],
  [/\.bcmap$/u, "PDF character map"],
  [/\.(?:mp3|wav|ogg)$/u, "audio"],
  [/\.(?:png|jpe?g|gif|svg|webp|ico)$/u, "image"],
  [/\.json$/u, "data"],
  [/\.html$/u, "document"],
];

/**
 * What the chunks that load assets at use do, for people reading the inventory. A chunk the rules
 * do not cover is listed by name.
 */
const FEATURES = [
  [/DeviceStreamView|phoneViewer|duoViewer/u, "device previews (phone and tablet frames)"],
  [/ThreadTerminalDrawer/u, "terminal"],
  [/DiffWorkerPoolProvider/u, "diff rendering"],
  [/^_?diffRendering/u, "app styles, image attachments and diff rendering"],
  [/imageDecode|imageCompression|heic/u, "image attachments"],
  [/collapsible|pcmWorklet/u, "voice input"],
  [/readAloud/u, "read aloud"],
  [/^src\/main\.tsx$/u, "notification and capture sounds"],
  [/PdfViewer/u, "PDF preview"],
  [/BinaryViewer|binaryPreview/u, "binary file preview"],
  [/LargeTextViewer|largeText/u, "large text file preview"],
  [/office|OfficeFilePreview|presentation|spreadsheet|document\.worker|docx|ooxml/iu, "Office document preview"],
  [/decodeImagePreview/u, "image file preview"],
  [/sql-wasm/u, "binary file preview"],
  [/UseInAnotherAppDialog/u, "Use in another app (MCP) dialog"],
  [/T3AppIcon/u, "source control app icon"],
];
const featureOf = (name) => FEATURES.find(([pattern]) => pattern.test(name))?.[1] ?? null;

const kindOf = (path) => KINDS.find(([pattern]) => pattern.test(path))?.[1] ?? "other";

function userName(key, record) {
  if (record.src && !record.src.startsWith("../")) return record.src;
  return record.name ?? key;
}

/** Lists the on-demand JavaScript and CSS the window retains and every asset fetched at use. */
export function analyzeManifest(manifest) {
  const assetFiles = new Set();
  for (const record of Object.values(manifest)) for (const asset of record.assets ?? []) assetFiles.add(asset);
  const js = new Set();
  const css = new Set();
  const workerChunks = new Set();
  for (const record of Object.values(manifest)) {
    for (const sheet of record.css ?? []) css.add(sheet);
    if (!JS.test(record.file)) continue;
    if (record.isWorker) workerChunks.add(record.file);
    // Entries load as their document's own script; assets referenced by URL load in workers or
    // other documents, never as a module of the window.
    else if (!record.isEntry && !assetFiles.has(record.file)) js.add(record.file);
  }
  for (const file of js) workerChunks.delete(file);

  const users = new Map();
  for (const [key, record] of Object.entries(manifest)) {
    for (const asset of record.assets ?? []) {
      const list = users.get(asset) ?? new Set();
      list.add(userName(key, record));
      users.set(asset, list);
    }
  }
  const atUse = [...users.entries()]
    .map(([file, names]) => {
      const usedBy = [...names].sort();
      const kind = kindOf(file);
      const named = usedBy.map(featureOf).filter(Boolean);
      // Office previews' workers share their font chunks under generic names.
      const features = [...new Set(named.length > 0 ? named : kind === "compressed font" ? ["Office document preview"] : [])];
      return { file, kind, usedBy, features };
    })
    .sort((a, b) => (a.file < b.file ? -1 : 1));
  const entries = Object.entries(manifest)
    .filter(([, record]) => record.isEntry)
    .map(([key, record]) => ({ document: key, file: record.file }));
  return {
    retain: { js: [...js].sort().map((file) => `/${file}`), css: [...css].sort().map((file) => `/${file}`) },
    workerChunks: [...workerChunks].sort(),
    atUse,
    entries,
  };
}

/** Lists the build's files that the manifest does not name, such as public files and copied directories. */
export function unlistedFiles(dist, manifest) {
  const listed = new Set([".vite/manifest.json"]);
  for (const record of Object.values(manifest)) {
    listed.add(record.file);
    for (const file of [...(record.css ?? []), ...(record.assets ?? [])]) listed.add(file);
  }
  const walk = (directory, prefix) =>
    readdirSync(directory)
      .sort()
      .flatMap((name) => (statSync(join(directory, name)).isDirectory() ? walk(join(directory, name), `${prefix}${name}/`) : [`${prefix}${name}`]));
  return walk(dist, "")
    .filter((file) => !listed.has(file) && !file.endsWith(".map"))
    .map((file) => ({ file, kind: kindOf(file), bytes: statSync(join(dist, file)).size }));
}

/** Fonts and other files the build's stylesheets reference, which load when the page first needs them. */
export function stylesheetReferences(dist, cssFiles) {
  const references = [];
  for (const sheet of cssFiles) {
    const text = readFileSync(join(dist, sheet.replace(/^\//u, "")), "utf8");
    for (const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gu)) {
      if (/^(?:data:|#|%23)/u.test(match[1])) continue;
      references.push({ file: match[1].replace(/^\//u, ""), kind: kindOf(match[1]), stylesheet: sheet });
    }
  }
  return references.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.stylesheet < b.stylesheet ? -1 : 1));
}

/** Writes the build data into index.html in place of the marker the change set added. */
export function fillBuildData(indexHtml, data) {
  const count = indexHtml.split(BUILD_DATA_MARKER).length - 1;
  if (count !== 1) throw new Error(`index.html holds the Kiroshi build data marker ${count} times; it must hold it once. Check the retention/build-data change.`);
  const json = JSON.stringify(data).replaceAll("<", "\\u003c");
  return indexHtml.replace(BUILD_DATA_MARKER, () => BUILD_DATA_MARKER.replace("{}", json));
}
