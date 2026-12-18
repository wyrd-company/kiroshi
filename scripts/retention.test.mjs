// Tests for scripts/retention.mjs and the pure parts of the retention runtime in
// derivation/web/kiroshi/retention.ts. No network.
//
//   node --test scripts/
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { absoluteCssUrls, failedStylesheetUrl, parseBuildData } from "../derivation/web/kiroshi/retention.ts";
import { analyzeManifest, BUILD_DATA_MARKER, fillBuildData, stylesheetReferences } from "./retention.mjs";

const scratch = mkdtempSync(join(tmpdir(), "retention-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

describe("retention lists", () => {
  const manifest = {
    "index.html": { file: "assets/index-a.js", isEntry: true, imports: ["_shared-b.js"], dynamicImports: ["src/main.tsx"] },
    "other.html": { file: "assets/other-c.js", isEntry: true },
    "src/main.tsx": { file: "assets/main-d.js", isDynamicEntry: true, css: ["assets/main-e.css"], assets: ["assets/sound-f.mp3"] },
    "_shared-b.js": { file: "assets/shared-b.js", css: ["assets/main-e.css"] },
    "src/View.tsx": { file: "assets/View-g.js", isDynamicEntry: true, css: ["assets/View-h.css"], assets: ["assets/view.worker-i.js", "assets/model-j.glb"] },
    "_worker_assets/view.worker-i.js": { file: "assets/view.worker-i.js", isWorker: true, isWorkerEntry: true },
    "_worker_assets/inner-k.js": { file: "assets/inner-k.js", isWorker: true },
    "_worker_assets/shared-b.js": { file: "assets/shared-b.js", isWorker: true },
    "pdf.worker.min.mjs": { file: "assets/pdf.worker-l.mjs" },
    "src/components/files/PdfViewer.tsx": { file: "assets/Pdf-m.js", isDynamicEntry: true, assets: ["assets/pdf.worker-l.mjs"] },
  };

  test("retains window chunks and stylesheets, not entries, worker chunks or URL assets", () => {
    const analysis = analyzeManifest(manifest);
    assert.deepEqual(analysis.retain.js, ["/assets/Pdf-m.js", "/assets/View-g.js", "/assets/main-d.js", "/assets/shared-b.js"]);
    assert.deepEqual(analysis.retain.css, ["/assets/View-h.css", "/assets/main-e.css"]);
    assert.deepEqual(analysis.workerChunks, ["assets/inner-k.js", "assets/view.worker-i.js"]);
    assert.deepEqual(
      analysis.atUse.map((asset) => [asset.file, asset.kind, asset.usedBy]),
      [
        ["assets/model-j.glb", "3D model", ["src/View.tsx"]],
        ["assets/pdf.worker-l.mjs", "worker or script", ["src/components/files/PdfViewer.tsx"]],
        ["assets/sound-f.mp3", "audio", ["src/main.tsx"]],
        ["assets/view.worker-i.js", "worker or script", ["src/View.tsx"]],
      ],
    );
    assert.deepEqual(analysis.atUse.find((asset) => asset.file === "assets/pdf.worker-l.mjs").features, ["PDF preview"]);
  });

  test("lists the files stylesheets reference", () => {
    const dist = join(scratch, "dist-css");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "assets/a.css"), '@font-face{src:url(/assets/f.woff2)}b{background:url("data:image/png;base64,AA")}c{background:url(./i.png)}');
    assert.deepEqual(stylesheetReferences(dist, ["/assets/a.css"]), [
      { file: "./i.png", kind: "image", stylesheet: "/assets/a.css" },
      { file: "assets/f.woff2", kind: "font", stylesheet: "/assets/a.css" },
    ]);
  });

  test("fills the build data into the one marker, escaping markup", () => {
    const html = `<head>${BUILD_DATA_MARKER}</head>`;
    const filled = fillBuildData(html, { version: 1, release: "v</script>", retain: { js: ["/assets/a.js"], css: [] } });
    assert.equal(filled, '<head><script type="application/json" id="kiroshi-build">{"version":1,"release":"v\\u003c/script>","retain":{"js":["/assets/a.js"],"css":[]}}</script></head>');
    assert.deepEqual(parseBuildData(filled.match(/>(\{.*\})</u)[1]), { version: 1, release: "v</script>", retain: { js: ["/assets/a.js"], css: [] } });
    assert.throws(() => fillBuildData("<head></head>", {}), /marker 0 times/);
    assert.throws(() => fillBuildData(html + html, {}), /marker 2 times/);
  });
});

describe("retention runtime helpers", () => {
  test("reads only well-formed build data", () => {
    assert.equal(parseBuildData("{}"), null);
    assert.equal(parseBuildData("not json"), null);
    assert.equal(parseBuildData(null), null);
    assert.equal(parseBuildData('{"version":1,"release":"v1","retain":{"js":["https://elsewhere.example/a.js"],"css":[]}}'), null);
    assert.deepEqual(parseBuildData('{"version":1,"release":"v1","retain":{"js":["/assets/a.js"],"css":["/assets/b.css"]}}'), { version: 1, release: "v1", retain: { js: ["/assets/a.js"], css: ["/assets/b.css"] } });
  });

  test("recognizes the preload helper's stylesheet failure and nothing else", () => {
    assert.equal(failedStylesheetUrl(new Error("Unable to preload CSS for t3code://app/assets/PdfViewer-x.css")), "t3code://app/assets/PdfViewer-x.css");
    assert.equal(failedStylesheetUrl(new Error("Failed to fetch dynamically imported module: t3code://app/assets/a.js")), null);
    assert.equal(failedStylesheetUrl("Unable to preload CSS for x"), null);
  });

  test("resolves relative stylesheet references as the stylesheet's own link would", () => {
    const base = "t3code://app/assets/view.css";
    assert.equal(
      absoluteCssUrls('a{background:url(img/a.png)}b{src:url("../fonts/b.woff2")}c{x:url(/assets/c.png)}d{x:url(data:image/png;base64,AA)}e{x:url(#f)}', base),
      'a{background:url(t3code://app/assets/img/a.png)}b{src:url("t3code://app/fonts/b.woff2")}c{x:url(/assets/c.png)}d{x:url(data:image/png;base64,AA)}e{x:url(#f)}',
    );
  });
});
