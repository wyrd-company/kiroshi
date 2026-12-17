// Synthetic files for the signed Desktop check: a project whose previews exercise each kind of asset
// the build fetches at use, and a certificate authority for a private HTTPS service. Nothing here
// is real data.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { crc32 } from "node:zlib";

/** A zip archive with stored entries, enough for the Office and EPUB previews. */
export function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(content);
    const fileName = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, fileName, data);
    centrals.push(central, fileName);
    offset += local.length + fileName.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const DOCX = [
  ["[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
  ["_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
  ["word/document.xml", '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Synthetic Word document for Kiroshi</w:t></w:r></w:p></w:body></w:document>'],
];

const EPUB = [
  ["mimetype", "application/epub+zip"],
  ["META-INF/container.xml", '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
  ["content.opf", '<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">synthetic-kiroshi</dc:identifier><dc:title>Synthetic book</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata><manifest><item id="c1" href="chapter.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest><spine><itemref idref="c1"/></spine></package>'],
  ["chapter.xhtml", '<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Synthetic chapter</title></head><body><nav epub:type="toc"><ol><li><a href="chapter.xhtml">Synthetic chapter</a></li></ol></nav><p>Synthetic EPUB chapter for Kiroshi</p></body></html>'],
];

const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 55>>stream
BT /F1 18 Tf 24 72 Td (Synthetic PDF for Kiroshi) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;
export const PNG = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAApklEQVR42mMQE5NiAOIIIL4MxP+JxJehehhgmv+TiSMYSLQZwyUMFGgGYwwDFBRU/mdm5vwPCYkA8yUlZf+npWWCxRwcnAkbYGRk+v/Ll6//9+7dB9a8evVaMP/AgUNgw4k2AKSBkGa8BsAwPs1EGVBX10haIMIMuHr12v+LFy+D2eXlVaQbAApEbW19goYQjEaQISA+CBMVC+QkJIqTMsWZiaLsDABEA4MNxDpmUgAAAABJRU5ErkJggg==";

/** A 16 by 16 uncompressed RGB TIFF in one colour, which the browser cannot show by itself. */
export function tiff([red, green, blue] = [51, 102, 204]) {
  const width = 16;
  const entries = [
    [256, 3, 1, width],
    [257, 3, 1, width],
    [258, 3, 3, 134],
    [259, 3, 1, 1],
    [262, 3, 1, 2],
    [273, 4, 1, 140],
    [277, 3, 1, 3],
    [278, 3, 1, width],
    [279, 4, 1, width * width * 3],
    [284, 3, 1, 1],
  ];
  const file = Buffer.alloc(140 + width * width * 3);
  file.write("II", 0, "latin1");
  file.writeUInt16LE(42, 2);
  file.writeUInt32LE(8, 4);
  file.writeUInt16LE(entries.length, 8);
  for (const [index, [tag, type, count, value]] of entries.entries()) {
    const at = 10 + index * 12;
    file.writeUInt16LE(tag, at);
    file.writeUInt16LE(type, at + 2);
    file.writeUInt32LE(count, at + 4);
    if (type === 3 && count === 1) file.writeUInt16LE(value, at + 8);
    else file.writeUInt32LE(value, at + 8);
  }
  file.writeUInt32LE(0, 10 + entries.length * 12);
  for (let offset = 134; offset < 140; offset += 2) file.writeUInt16LE(8, offset);
  for (let pixel = 0; pixel < width * width; pixel += 1) file.set([red, green, blue], 140 + pixel * 3);
  return file;
}

/**
 * Writes a synthetic transcript for a copy of the stock Replay agent: the stock showcase, whose
 * reply ends with a formula, so read aloud has math to speak. Only the transcript's scenario
 * metadata and that reply differ from the stock file. Returns what the evidence records.
 */
export function writeReplayMath(root, upstream) {
  const agent = join(upstream, "apps", "server", "scripts", "dev-replay-agent.ts");
  const stock = join(upstream, "apps", "server", "scripts", "dev-replay", "showcase_transcript.ndjson");
  const lines = readFileSync(stock, "utf8").split("\n");
  const start = JSON.parse(lines[0]);
  start.scenario = "synthetic_math_reply";
  start.metadata = { generatedBy: "synthetic transcript for the Kiroshi signed Desktop check: the stock showcase with a formula" };
  lines[0] = JSON.stringify(start);
  const reply = lines.findIndex((line) => line.includes('"agent_message_chunk"') && line.includes("## Done"));
  if (reply < 0) throw new Error(`No final reply in ${stock}`);
  const frame = JSON.parse(lines[reply]);
  frame.frame.params.update.content.text += "\n\nThe helper keeps every value in range: $\\min(\\max(x, a), b)$ for $a \\le b$, and the midpoint is\n\n$$\\frac{a + b}{2}$$\n";
  lines[reply] = JSON.stringify(frame);
  const folder = join(root, "replay-math", "dev-replay");
  mkdirSync(folder, { recursive: true });
  const transcript = lines.join("\n");
  writeFileSync(join(folder, "showcase_transcript.ndjson"), transcript);
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");
  return { agent: { path: "apps/server/scripts/dev-replay-agent.ts", sha256: sha256(readFileSync(agent)), copiedUnchanged: true }, stockTranscript: { path: "apps/server/scripts/dev-replay/showcase_transcript.ndjson", sha256: sha256(readFileSync(stock)) }, syntheticTranscript: { sha256: sha256(transcript), changedLines: [1, reply + 1], formula: "$\\min(\\max(x, a), b)$, $a \\le b$ and $$\\frac{a + b}{2}$$" } };
}

/** Writes the synthetic project into `<root>/project`. */
export function writeProject(root) {
  const project = join(root, "project");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(project, "docs"), { recursive: true });
  writeFileSync(join(project, "README.md"), "# Synthetic project\n\nNo real data. Used by the Kiroshi signed Desktop check.\n");
  writeFileSync(join(project, "src", "greeting.ts"), 'export const greeting = "hello";\n');
  writeFileSync(join(project, "docs", "table.csv"), "name,value\nalpha,1\nbeta,2\n");
  writeFileSync(join(project, "docs", "sample.pdf"), PDF);
  writeFileSync(join(project, "docs", "mark.png"), Buffer.from(PNG, "base64"));
  writeFileSync(join(project, "docs", "mark.tiff"), tiff());
  writeFileSync(join(project, "docs", "diagram.mmd"), "flowchart LR\n  Stock --> Kiroshi\n");
  writeFileSync(join(project, "docs", "report.docx"), zip(DOCX));
  writeFileSync(join(project, "docs", "book.epub"), zip(EPUB));
  // Text in scripts whose fonts load only when text first needs them.
  writeFileSync(join(project, "docs", "scripts.md"), "# Scripts\n\nКириллица синтетическая. Ελληνικά συνθετικά. Tiếng Việt tổng hợp.\n");
  const database = new DatabaseSync(join(project, "docs", "sample.db"));
  database.exec("CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('alpha-row');");
  database.close();
  return project;
}

/**
 * Creates a synthetic certificate authority and a server certificate for `host` signed by it, with
 * openssl. Returns the paths. The authority's key never leaves `<directory>`.
 */
export function writeCertificates(directory, host) {
  mkdirSync(directory, { recursive: true });
  const at = (name) => join(directory, name);
  const openssl = (...args) => execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "3", "-subj", "/CN=Kiroshi synthetic CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout", at("ca-key.pem"), "-out", at("ca.pem"));
  openssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", `/CN=${host}`, "-keyout", at("key.pem"), "-out", at("server.csr"));
  writeFileSync(at("server.ext"), `subjectAltName=DNS:${host}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`);
  openssl("x509", "-req", "-in", at("server.csr"), "-CA", at("ca.pem"), "-CAkey", at("ca-key.pem"), "-CAcreateserial", "-days", "3", "-extfile", at("server.ext"), "-out", at("cert.pem"));
  return { ca: at("ca.pem"), cert: at("cert.pem"), key: at("key.pem") };
}
