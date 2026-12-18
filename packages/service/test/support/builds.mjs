// A small synthetic build folder: an index.html, an entry module and a stylesheet.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function makeBuild(root, marker) {
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), `<!doctype html><title>${marker}</title><script type="module" src="/assets/entry.js"></script>\n`);
  writeFileSync(join(root, "assets", "entry.js"), `globalThis.marker = ${JSON.stringify(marker)};\n`);
  writeFileSync(join(root, "assets", "style.css"), "body { color: black; }\n");
  return root;
}
