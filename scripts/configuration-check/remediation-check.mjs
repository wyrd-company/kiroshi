#!/usr/bin/env node
// Targeted Chromium browser regression check of the open draft editor's layer identity: moving or
// removing a preceding layer while the personal layer editor is open keeps Apply attached to the
// original draft layer and never overwrites another layer or produces duplicate layer IDs.
//
// Usage:
//   node scripts/configuration-check/remediation-check.mjs --out <new evidence folder>
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { SYNTHETIC_CONFIGURATION_EXAMPLES } from "../../packages/service-contract/src/index.ts";
import { makeBuild } from "../../packages/service/test/support/builds.mjs";
import { freePort, signIn, startSignedIn } from "../../packages/service/test/support/extensions.mjs";
import { startProvider } from "../../packages/service/test/support/oidc-provider.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function parseArgs(argv) {
  let out = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out") out = argv[++i];
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  if (!out) throw new Error("Pass --out <evidence folder>.");
  return { out: resolve(out) };
}

async function ab(session, args) {
  const { stdout } = await execFileAsync("agent-browser", [...args, "--session", session], {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

async function abJson(session, js) {
  const raw = await ab(session, ["eval", js]);
  const parsed = JSON.parse(raw);
  return typeof parsed === "string" ? JSON.parse(parsed) : parsed;
}

async function waitFor(fn, description, timeoutMs = 15_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ""}`);
}

/**
 * Signs `user` in on the page, in a browser where the provider asks nothing. Opening the page is
 * enough; after a sign-out it takes **Sign in**.
 */
async function uiSignIn(session, serviceOrigin, provider, user, { afterSignOut = false } = {}) {
  provider.state.user = user;
  await ab(session, afterSignOut ? ["click", "#start-signin-btn"] : ["open", `${serviceOrigin}/controller/advanced/effective`]);
  await waitFor(
    () =>
      abJson(
        session,
        `JSON.stringify((() => {
          const ws = document.getElementById("workspace-view");
          return Boolean(ws && !ws.hidden && document.getElementById("account-name")?.textContent?.trim());
        })())`,
      ),
    `signed-in workspace for ${user.sub}`,
  );
}

async function main() {
  const { out } = parseArgs(process.argv.slice(2));
  const shotsDir = join(out, "screenshots");
  mkdirSync(shotsDir, { recursive: true });

  const runId = randomBytes(4).toString("hex");
  const s1Browser = `kiroshi-r1-s1-${runId}`;
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-config-remediation-"));

  const commit = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const dirty = execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], { encoding: "utf8" }).trim() !== "";

  const report = {
    status: "failed",
    completed: false,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    commit,
    dirty,
    node: process.version,
    checks: [],
    screenshots: [],
  };

  const record = (name, ok, details) => {
    report.checks.push({ name, ok, details });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${typeof details === "string" ? details : JSON.stringify(details)}`);
    if (!ok) throw new Error(`Check failed: ${name}`);
  };

  const shot = async (session, filename) => {
    const file = join(shotsDir, filename);
    await ab(session, ["screenshot", file, "--full"]);
    report.screenshots.push(filename);
    return file;
  };

  const ANA = { sub: "ana-owner", name: "Ana Owner", email: "ana@example.invalid" };
  const BEN = { sub: "ben-member", name: "Ben Member", email: "ben@example.invalid" };

  let provider = null;
  let service = null;

  try {
    provider = await startProvider({ clients: { "kiroshi-personal": { redirectUris: [] } } });
    const port = await freePort();
    provider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port}/oauth/callback`);
    const build = makeBuild(join(scratch, "build"), "synthetic-build");
    service = await startSignedIn({
      scratch,
      provider,
      port,
      options: { build, owners: JSON.stringify([ANA.sub]) },
    });

    // Publish base rev 1 via owner API so Ben starts on rev 1.
    provider.state.user = ANA;
    const anaSignIn = await signIn(service, provider);
    const anaToken = anaSignIn.done.body.session;
    const pub1 = await service.api("configuration/base", {
      method: "POST",
      session: anaToken,
      body: {
        expectedRevision: 0,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
    });
    if (pub1.status !== 201) throw new Error(`Expected 201 on pub1, got ${pub1.status}`);

    // --- Open draft editor identity across reorder and preceding-row removal ---
    await uiSignIn(s1Browser, service.origin, provider, BEN);
    await ab(s1Browser, ["set", "viewport", "1280", "900"]);
    await ab(s1Browser, ["click", "#tab-personal"]);
    await ab(s1Browser, ["click", "#personal-load-example-btn"]);

    // Edit Workstation defaults (#1), move it below Focus mode (#2) while editor stays open, then Apply & Save.
    await ab(s1Browser, ["click", 'button[aria-label="Edit layer Workstation defaults"]']);
    await ab(s1Browser, ["click", 'button[aria-label="Move layer Workstation defaults down"]']);
    const headingAfterMove = await ab(s1Browser, ["get", "text", "#personal-editor-heading"]);
    await abJson(
      s1Browser,
      `JSON.stringify((() => {
        document.getElementById("personal-layer-plugins").value = JSON.stringify({
          "example.notes": { enabled: true, settings: { defaultFormat: "plain", maxItems: 30, tags: ["local", "moved"] } },
          "example.probe": { enabled: true, settings: { verbosity: "verbose" } }
        }, null, 2);
        return true;
      })())`,
    );
    await ab(s1Browser, ["click", "#personal-layer-editor button[type='submit']"]);
    const rowsAfterMoveApply = await abJson(
      s1Browser,
      `JSON.stringify([...document.querySelectorAll("#personal-layers-list li")].map((li) => ({
        id: li.dataset.layerId,
        text: li.textContent.trim()
      })))`,
    );
    await ab(s1Browser, ["click", "#personal-save-btn"]);
    await waitFor(
      () => abJson(s1Browser, `JSON.stringify(document.getElementById("stat-personal-rev")?.textContent?.trim() === "rev 1")`),
      "Ben personal rev 1 saved after move-while-editing",
    );
    await shot(s1Browser, "01-editor-reorder-preserved.png");
    record(
      "editor_reorder_preserves_target_layer",
      headingAfterMove === "Edit personal layer #2" &&
        rowsAfterMoveApply.length === 2 &&
        rowsAfterMoveApply[0].id === "focus" &&
        rowsAfterMoveApply[1].id === "workstation",
      { headingAfterMove, ids: rowsAfterMoveApply.map((r) => r.id) },
    );

    // Edit Workstation defaults (#2), remove preceding row Focus mode (#1) while editor stays open, then Apply & Save.
    await ab(s1Browser, ["click", 'button[aria-label="Edit layer Workstation defaults"]']);
    await ab(s1Browser, ["click", 'button[aria-label="Remove layer Focus mode"]']);
    const headingAfterRemove = await ab(s1Browser, ["get", "text", "#personal-editor-heading"]);
    await abJson(
      s1Browser,
      `JSON.stringify((() => {
        document.getElementById("personal-layer-plugins").value = JSON.stringify({
          "example.notes": { enabled: true, settings: { defaultFormat: "plain", maxItems: 22, tags: ["local"] } },
          "example.probe": { enabled: true, settings: { verbosity: "verbose" } }
        }, null, 2);
        return true;
      })())`,
    );
    await ab(s1Browser, ["click", "#personal-layer-editor button[type='submit']"]);
    await ab(s1Browser, ["click", "#personal-save-btn"]);
    await waitFor(
      () => abJson(s1Browser, `JSON.stringify(document.getElementById("stat-personal-rev")?.textContent?.trim() === "rev 2")`),
      "Ben personal rev 2 saved after preceding-row removal",
    );
    const rowsAfterRemoveSave = await abJson(
      s1Browser,
      `JSON.stringify([...document.querySelectorAll("#personal-layers-list li")].map((li) => li.dataset.layerId))`,
    );
    record(
      "editor_preceding_removal_preserves_target_layer",
      headingAfterRemove === "Edit personal layer #1" && rowsAfterRemoveSave.length === 1 && rowsAfterRemoveSave[0] === "workstation",
      { headingAfterRemove, rowsAfterRemoveSave },
    );

    const errors = await ab(s1Browser, ["errors"]);
    record("no_browser_errors", errors === "" || errors.includes("No errors"), { errors });

    report.completed = true;
    report.status = "passed";
  } finally {
    report.finishedAt = new Date().toISOString();
    try {
      await ab(s1Browser, ["close"]);
    } catch {}
    if (service) await service.stop();
    if (provider) await provider.close();
    rmSync(scratch, { recursive: true, force: true });

    writeFileSync(join(out, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    const lines = [
      `# Layered configuration Round 1 remediation browser check`,
      ``,
      `- Status: **${report.status}** (completed: ${report.completed})`,
      `- Revision: \`${report.commit}\`${report.dirty ? " (dirty working tree)" : ""}`,
      `- Node.js: \`${report.node}\``,
      `- Started: ${report.startedAt}`,
      `- Finished: ${report.finishedAt}`,
      ``,
      `## Checks`,
      ``,
      `| Check | Result | Details |`,
      `| --- | --- | --- |`,
      ...report.checks.map(
        (c) => `| \`${c.name}\` | ${c.ok ? "PASS" : "FAIL"} | ${typeof c.details === "string" ? c.details : `\`${JSON.stringify(c.details)}\``} |`,
      ),
      ``,
      `## Screenshots`,
      ``,
      ...report.screenshots.map((s) => `- \`screenshots/${s}\``),
      ``,
    ];
    writeFileSync(join(out, "report.md"), lines.join("\n"));
  }

  if (!report.completed || report.status !== "passed") process.exit(1);
  console.log(`\nALL ${report.checks.length} TARGETED REMEDIATION BROWSER CHECKS PASSED. Evidence written to ${out}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
