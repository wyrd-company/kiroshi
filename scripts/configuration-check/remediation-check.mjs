#!/usr/bin/env node
// Targeted Chromium browser regression check for Review Round 1 P1 findings on PR #29:
//   1. Open draft editor layer identity: moving or removing a preceding layer while the personal
//      layer editor is open keeps Apply attached to the original draft layer and never overwrites
//      another layer or produces duplicate layer IDs.
//   2. Overlapping sessions for the same user: refreshing an older pinned session does not
//      overwrite a newer adopted rollback revision, and fallback never advances an older pinned
//      session forward when a newer session saves personal settings valid only on a newer base.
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
import { extractConfirmToken, freePort, signIn, startSignedIn } from "../../packages/service/test/support/extensions.mjs";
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

async function uiSignIn(session, provider, user) {
  provider.state.user = user;
  await ab(session, ["click", "#start-signin-btn"]);
  const pending = await waitFor(
    () =>
      abJson(
        session,
        `JSON.stringify((() => {
          const area = document.getElementById("signin-pending-area");
          if (!area || area.hidden) return null;
          return {
            code: document.getElementById("signin-code")?.textContent?.trim() || "",
            href: document.getElementById("signin-provider-link")?.getAttribute("href") || ""
          };
        })())`,
      ),
    `pending sign-in UI for ${user.sub}`,
  );
  const callbackUrl = await provider.authorize(pending.href);
  const landed = await fetch(callbackUrl);
  const html = await landed.text();
  if (landed.status !== 200) throw new Error(`GET /oauth/callback failed with ${landed.status}`);
  const token = extractConfirmToken(html);
  if (!token) throw new Error("Confirmation token missing on /oauth/callback page.");
  const target = new URL(callbackUrl);
  const postRes = await fetch(`${target.origin}${target.pathname}`, {
    method: "POST",
    headers: {
      Origin: target.origin,
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ token, code: pending.code, action: "confirm" }).toString(),
  });
  if (postRes.status !== 200) throw new Error(`POST /oauth/callback failed with ${postRes.status}`);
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
  const s2Browser = `kiroshi-r1-s2-${runId}`;
  const s3Browser = `kiroshi-r1-s3-${runId}`;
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

    // --- P1 #1: Open draft editor identity across reorder and preceding-row removal ---
    await ab(s1Browser, ["open", `${service.origin}/controller`]);
    await ab(s1Browser, ["set", "viewport", "1280", "900"]);
    await uiSignIn(s1Browser, provider, BEN);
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

    // --- P1 #2: Overlapping sessions for Ben (S1 pinned rev 1 stays open while S2 adopts rev 2, then rev 3) ---
    // Publish base rev 2 (tightened: markdown-only, maxItemsLimit 15).
    const pub2 = await service.api("configuration/base", {
      method: "POST",
      session: anaToken,
      body: {
        expectedRevision: 1,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer,
      },
    });
    if (pub2.status !== 201) throw new Error(`Expected 201 on pub2, got ${pub2.status}`);

    // Open overlapping Browser Session 2 for Ben (pins base rev 2), fix personal layer -> adopts rev 2!
    await ab(s2Browser, ["open", `${service.origin}/controller`]);
    await ab(s2Browser, ["set", "viewport", "1280", "900"]);
    await uiSignIn(s2Browser, provider, BEN);
    await ab(s2Browser, ["click", "#goto-personal-btn"]);
    await ab(s2Browser, ["click", 'button[aria-label="Edit layer Workstation defaults"]']);
    await abJson(
      s2Browser,
      `JSON.stringify((() => {
        document.getElementById("personal-layer-plugins").value = JSON.stringify({
          "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: 12, tags: ["local"] } },
          "example.probe": { enabled: true, settings: { verbosity: "verbose" } }
        }, null, 2);
        return true;
      })())`,
    );
    await ab(s2Browser, ["click", "#personal-layer-editor button[type='submit']"]);
    await ab(s2Browser, ["click", "#personal-save-btn"]);
    await waitFor(
      () => abJson(s2Browser, `JSON.stringify(document.getElementById("stat-active-base")?.textContent?.trim() === "rev 2")`),
      "S2 adopted rev 2",
    );

    // Refresh still-open S1 (pinned rev 1) -> validates on rev 1, MUST NOT regress known-good rollback rev 2!
    await ab(s1Browser, ["click", "#refresh-btn"]);
    await waitFor(
      () => abJson(s1Browser, `JSON.stringify(document.getElementById("stat-latest-base")?.textContent?.trim() === "rev 2")`),
      "S1 refreshed while rev 2 is latest",
    );

    // Publish base rev 3 (stricter limit 5 -> conflicts with maxItems 12).
    const pub3 = await service.api("configuration/base", {
      method: "POST",
      session: anaToken,
      body: {
        expectedRevision: 2,
        summary: "v3 stricter limit 5",
        layer: {
          ...SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer,
          plugins: {
            ...SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer.plugins,
            "example.notes": {
              enabled: true,
              settings: {
                ...SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer.plugins["example.notes"].settings,
                maxItems: 5,
                maxItemsLimit: 5,
              },
            },
          },
        },
      },
    });
    if (pub3.status !== 201) throw new Error(`Expected 201 on pub3, got ${pub3.status}`);

    // Open Browser Session 3 for Ben (pins base rev 3) -> must roll back to rev 2 (NOT rev 1!).
    await ab(s3Browser, ["open", `${service.origin}/controller`]);
    await ab(s3Browser, ["set", "viewport", "1280", "900"]);
    await uiSignIn(s3Browser, provider, BEN);
    const s3Rollback = await waitFor(
      () =>
        abJson(
          s3Browser,
          `JSON.stringify((() => {
            const banner = document.getElementById("rollback-banner");
            if (!banner || banner.hidden) return null;
            return {
              active: document.getElementById("stat-active-base")?.textContent?.trim(),
              latest: document.getElementById("stat-latest-base")?.textContent?.trim(),
              rollbackText: document.getElementById("rollback-text")?.textContent?.trim()
            };
          })())`,
        ),
      "S3 rollback banner",
    );
    await shot(s3Browser, "02-overlapping-preserves-rev2-rollback.png");
    record(
      "overlapping_old_session_refresh_preserves_rev2_rollback",
      s3Rollback.active === "rev 2" && s3Rollback.latest === "rev 3" && s3Rollback.rollbackText.includes("base rev 2"),
      s3Rollback,
    );

    // Publish base rev 4 relaxing limit to 100; Ben signs into S3 fresh (pins rev 4) and saves maxItems: 40;
    // then still-open S2 (pinned rev 2) refreshes -> MUST stay at rev 2 with snapshot maxItems: 12, NEVER move to rev 4!
    const pub4 = await service.api("configuration/base", {
      method: "POST",
      session: anaToken,
      body: {
        expectedRevision: 3,
        summary: "v4 relaxed limit 100",
        layer: {
          ...SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer,
          plugins: {
            ...SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer.plugins,
            "example.notes": {
              enabled: true,
              settings: {
                ...SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer.plugins["example.notes"].settings,
                maxItems: 20,
                maxItemsLimit: 100,
              },
            },
          },
        },
      },
    });
    if (pub4.status !== 201) throw new Error(`Expected 201 on pub4, got ${pub4.status}`);

    await ab(s3Browser, ["click", "#sign-out-btn"]);
    await waitFor(() => abJson(s3Browser, `JSON.stringify(!document.getElementById("signin-view")?.hidden)`), "S3 signed out");
    await uiSignIn(s3Browser, provider, BEN);
    await ab(s3Browser, ["click", "#tab-personal"]);
    await ab(s3Browser, ["click", 'button[aria-label="Edit layer Workstation defaults"]']);
    await abJson(
      s3Browser,
      `JSON.stringify((() => {
        document.getElementById("personal-layer-plugins").value = JSON.stringify({
          "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: 40, tags: ["local"] } },
          "example.probe": { enabled: true, settings: { verbosity: "verbose" } }
        }, null, 2);
        return true;
      })())`,
    );
    await ab(s3Browser, ["click", "#personal-layer-editor button[type='submit']"]);
    await ab(s3Browser, ["click", "#personal-save-btn"]);
    await waitFor(
      () => abJson(s3Browser, `JSON.stringify(document.getElementById("stat-active-base")?.textContent?.trim() === "rev 4" && document.getElementById("stat-personal-rev")?.textContent?.trim() === "rev 4")`),
      "S3 saved maxItems 40 on rev 4",
    );

    // Refresh still-open S2 (pinned to rev 2): must stay pinned at rev 2 with fallback maxItems: 12 and rollback banner!
    await ab(s2Browser, ["click", "#tab-effective"]);
    await ab(s2Browser, ["click", "#refresh-btn"]);
    const s2PinnedState = await waitFor(
      () =>
        abJson(
          s2Browser,
          `JSON.stringify((() => {
            const banner = document.getElementById("rollback-banner");
            if (!banner || banner.hidden) return null;
            return {
              active: document.getElementById("stat-active-base")?.textContent?.trim(),
              latest: document.getElementById("stat-latest-base")?.textContent?.trim(),
              pendingVisible: !document.getElementById("pending-update-banner")?.hidden,
              effectiveText: document.getElementById("effective-tbody")?.textContent?.trim(),
              settings: Object.fromEntries(
                [...document.querySelectorAll("#effective-tbody .setting-row")].map((row) => [
                  row.querySelector(".setting-key")?.textContent?.replace(/:$/u, "").trim(),
                  row.querySelector(".setting-val")?.textContent?.trim(),
                ]),
              ),
              conflicts: [...document.querySelectorAll("#rollback-conflicts-list li")].map((li) => li.textContent)
            };
          })())`,
        ),
      "S2 pinned rollback state after S3 relaxed personal update",
    );
    await shot(s2Browser, "03-overlapping-old-session-stays-pinned-rev2.png");
    const s1Errors = await ab(s1Browser, ["errors"]);
    const s2Errors = await ab(s2Browser, ["errors"]);
    const s3Errors = await ab(s3Browser, ["errors"]);
    record(
      "overlapping_old_session_never_advances_past_pinned_base",
      s2PinnedState.active === "rev 2" &&
        s2PinnedState.latest === "rev 4" &&
        s2PinnedState.pendingVisible &&
        s2PinnedState.settings.maxItems === "12" &&
        s2PinnedState.settings.maxItemsLimit === "15" &&
        !s2PinnedState.effectiveText.includes("Team base · rev 4") &&
        s2PinnedState.conflicts.some((c) => c.includes("maxItems") && c.includes("maxItemsLimit")) &&
        (s1Errors === "" || s1Errors.includes("No errors")) &&
        (s2Errors === "" || s2Errors.includes("No errors")) &&
        (s3Errors === "" || s3Errors.includes("No errors")),
      {
        active: s2PinnedState.active,
        latest: s2PinnedState.latest,
        pendingVisible: s2PinnedState.pendingVisible,
        maxItems: s2PinnedState.settings.maxItems,
        maxItemsLimit: s2PinnedState.settings.maxItemsLimit,
        conflicts: s2PinnedState.conflicts,
        errors: { s1Errors, s2Errors, s3Errors },
      },
    );

    report.completed = true;
    report.status = "passed";
  } finally {
    report.finishedAt = new Date().toISOString();
    for (const s of [s1Browser, s2Browser, s3Browser]) {
      try {
        await ab(s, ["close"]);
      } catch {}
    }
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
