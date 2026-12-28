// What is new in a version, from the changelog that its author packed with it.
import { comparePackageVersions, isApiValue } from "@wyrd-company/kiroshi-service-contract";

/** As much of one version's notes as an answer carries. */
const MAX_NOTES_LENGTH = 20_000;
/** A heading that names a version, such as `## 1.2.0`, `## [1.2.0] - 2026-12-27` or `# v1.2.0`. */
const VERSION_HEADING = /^#{1,6}[ \t]+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?![\w.-]).*$/gmu;

/** The sections of a changelog for the versions after `installed`, up to `version`, the newest first. */
export function releaseNotes(changelog, installed, version) {
  // Text from a package that anyone can publish: no control characters, and nothing that turns the direction of what follows.
  const text = changelog.replace(/\r\n?/gu, "\n").replace(/[^\P{Cc}\n\t]|[\u202A-\u202E\u2066-\u2069]/gu, "");
  const headings = [...text.matchAll(VERSION_HEADING)];
  return headings
    .map((heading, index) => ({ version: heading[1], text: text.slice(heading.index + heading[0].length, headings[index + 1]?.index).trim().slice(0, MAX_NOTES_LENGTH).toWellFormed() }))
    .filter((notes) => notes.text !== "" && isApiValue("PackageVersion", notes.version) && comparePackageVersions(notes.version, installed) > 0 && comparePackageVersions(notes.version, version) <= 0)
    .sort((a, b) => comparePackageVersions(b.version, a.version));
}
