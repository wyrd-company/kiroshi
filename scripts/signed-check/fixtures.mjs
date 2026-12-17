// Synthetic files for the signed Desktop check: a project whose previews exercise each kind of asset
// the build fetches at use, and a certificate authority for a private HTTPS service. Nothing here
// is real data.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
const PNG = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAApklEQVR42mMQE5NiAOIIIL4MxP+JxJehehhgmv+TiSMYSLQZwyUMFGgGYwwDFBRU/mdm5vwPCYkA8yUlZf+npWWCxRwcnAkbYGRk+v/Ll6//9+7dB9a8evVaMP/AgUNgw4k2AKSBkGa8BsAwPs1EGVBX10haIMIMuHr12v+LFy+D2eXlVaQbAApEbW19goYQjEaQISA+CBMVC+QkJIqTMsWZiaLsDABEA4MNxDpmUgAAAABJRU5ErkJggg==";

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
