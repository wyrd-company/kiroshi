#!/usr/bin/env node
// Repeatable end-to-end live browser check for Kiroshi layered configuration and the Controller
// configuration web UI (/controller). Uses two isolated synthetic browser sessions (Ana as service
// owner, Ben as non-owner member) against an isolated Kiroshi Controller and synthetic OIDC
// provider, and verifies stock Desktop signed asset serving stays independent of sign-in.
//
// Usage:
//   node scripts/configuration-check/live-check.mjs --out <new evidence folder>
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { decideCall } from "../../packages/service-contract/src/index.ts";
import { makeBuild } from "../../packages/service/test/support/builds.mjs";
import { fetchAsset, openWatch } from "../../packages/service/test/support/desktop.mjs";
import { extractConfirmToken, freePort, startSignedIn } from "../../packages/service/test/support/extensions.mjs";
import { startProvider } from "../../packages/service/test/support/oidc-provider.mjs";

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

/** Completes the real browser OIDC + PKCE + explicit same-origin POST confirmation for `user` in `session`. */
async function uiSignIn(session, serviceOrigin, provider, user) {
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
  if (!pending.code || !pending.href) throw new Error("Missing confirmation code or provider URL in UI.");

  // Simulate the user opening the identity provider link in their system browser and submitting
  // the confirmation code shown in the UI on the Controller's /oauth/callback confirmation page.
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

  // Wait for /controller's automatic polling to receive the session and render the workspace.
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
  const sessionToken = await abJson(session, `JSON.stringify(sessionStorage.getItem("kiroshi.controller.session") || "")`);
  if (!sessionToken) throw new Error("Expected bearer session in sessionStorage.");
  return { sessionToken, serviceOrigin };
}

async function main() {
  const { out } = parseArgs(process.argv.slice(2));
  const shotsDir = join(out, "screenshots");
  mkdirSync(shotsDir, { recursive: true });

  const runId = randomBytes(4).toString("hex");
  const anaSession = `kiroshi-cfg-ana-${runId}`;
  const benSession = `kiroshi-cfg-ben-${runId}`;
  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-config-live-"));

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
  let watch = null;

  try {
    provider = await startProvider({
      clients: { "kiroshi-personal": { redirectUris: [] } },
    });
    const port = await freePort();
    provider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port}/oauth/callback`);
    const build = makeBuild(join(scratch, "build"), "synthetic-build");
    service = await startSignedIn({
      scratch,
      provider,
      port,
      options: {
        build,
        owners: JSON.stringify([ANA.sub]),
      },
    });

    // 1. Stock Desktop independence before any sign-in.
    watch = await openWatch(service.origin);
    const rootAsset = await fetchAsset(service.origin, "/", watch.identity, { accept: "text/html" });
    const configAsset = await fetchAsset(service.origin, "/kiroshi-config.json", watch.identity);
    const signedControllerRoute = await fetchAsset(service.origin, "/controller", watch.identity, { accept: "text/html" });
    record(
      "stock_independence_before_signin",
      Boolean(watch && rootAsset.status === 200 && configAsset.status === 200 && signedControllerRoute.status === 200 && !signedControllerRoute.body.toString().includes("Kiroshi Controller")),
      "Signed Desktop watch and assets work with no Kiroshi session; signed /controller serves build index.html.",
    );

    // 2. Owner (Ana) opens /controller, signs in via real OIDC + POST confirmation, publishes Team Base v1.
    await ab(anaSession, ["open", `${service.origin}/controller`]);
    await ab(anaSession, ["set", "viewport", "1280", "900"]);
    await waitFor(
      () => abJson(anaSession, `JSON.stringify(Boolean(document.getElementById("start-signin-btn")))`),
      "Ana sign-in button",
    );
    await shot(anaSession, "01-signin-desktop.png");

    await uiSignIn(anaSession, service.origin, provider, ANA);
    const anaRole = await ab(anaSession, ["get", "text", "#account-role"]);
    record("owner_signin_ui", anaRole === "Service owner", `Ana signed in via browser OIDC with role "${anaRole}".`);

    // Publish Team Base v1 from Team Base tab.
    await ab(anaSession, ["click", "#tab-base"]);
    await ab(anaSession, ["click", "#base-load-v1-btn"]);
    await ab(anaSession, ["click", "#base-publish-btn"]);
    await waitFor(
      () => abJson(anaSession, `JSON.stringify(document.getElementById("stat-latest-base")?.textContent?.trim() === "rev 1")`),
      "base rev 1 published",
    );
    const anaTimingAfterPub1 = await abJson(
      anaSession,
      `JSON.stringify({
        active: document.getElementById("stat-active-base")?.textContent?.trim(),
        latest: document.getElementById("stat-latest-base")?.textContent?.trim(),
        pendingVisible: !document.getElementById("pending-update-banner")?.hidden
      })`,
    );
    await shot(anaSession, "02-owner-base-v1-published.png");
    record(
      "owner_publish_base_v1_and_timing",
      anaTimingAfterPub1.active === "rev 0" && anaTimingAfterPub1.latest === "rev 1" && anaTimingAfterPub1.pendingVisible,
      anaTimingAfterPub1,
    );

    // 3. Invalid base revision (missing explicit `enabled`) is rejected and rolls back to rev 1.
    await abJson(
      anaSession,
      `JSON.stringify((() => {
        const el = document.getElementById("base-layer-json");
        el.value = JSON.stringify({ id: "base", name: "Team base", plugins: { "example.notes": { settings: { maxItems: 5 } } } }, null, 2);
        return true;
      })())`,
    );
    await ab(anaSession, ["click", "#base-publish-btn"]);
    const invalidBaseUi = await waitFor(
      () =>
        abJson(
          anaSession,
          `JSON.stringify((() => {
            const box = document.getElementById("base-error-box");
            if (!box || box.hidden) return null;
            return {
              title: document.getElementById("base-error-title")?.textContent?.trim(),
              message: document.getElementById("base-error-message")?.textContent?.trim(),
              conflicts: [...document.querySelectorAll("#base-error-conflicts li")].map((li) => li.textContent),
              latest: document.getElementById("stat-latest-base")?.textContent?.trim()
            };
          })())`,
        ),
      "invalid base rollback error box",
    );
    await shot(anaSession, "03-owner-invalid-base-rollback.png");
    record(
      "invalid_base_revision_rollback",
      invalidBaseUi.latest === "rev 1" && invalidBaseUi.conflicts.some((c) => c.includes("missing_enabled") && c.includes("example.notes")),
      invalidBaseUi,
    );

    // 4. Second isolated session: Ben (Member) signs in AFTER base rev 1 -> pinned to rev 1.
    await ab(benSession, ["open", `${service.origin}/controller`]);
    await ab(benSession, ["set", "viewport", "1280", "900"]);
    await waitFor(
      () => abJson(benSession, `JSON.stringify(Boolean(document.getElementById("start-signin-btn")))`),
      "Ben sign-in button",
    );
    const { sessionToken: benToken } = await uiSignIn(benSession, service.origin, provider, BEN);
    const benRole = await ab(benSession, ["get", "text", "#account-role"]);
    await ab(benSession, ["click", "#tab-base"]);
    const benBaseReadonly = await abJson(
      benSession,
      `JSON.stringify({
        readonlyVisible: !document.getElementById("base-readonly-view")?.hidden,
        ownerFormHidden: Boolean(document.getElementById("base-owner-form")?.hidden)
      })`,
    );
    const benDirectPublish = await service.api("configuration/base", {
      method: "POST",
      session: benToken,
      body: { expectedRevision: 1, layer: { id: "base", name: "Hijack", plugins: {} } },
    });
    record(
      "member_owner_separation",
      benRole === "Member" && benBaseReadonly.readonlyVisible && benBaseReadonly.ownerFormHidden && benDirectPublish.status === 403 && benDirectPublish.body?.error?.reason === "not_owner",
      { benRole, benBaseReadonly, directStatus: benDirectPublish.status, directReason: benDirectPublish.body?.error?.reason },
    );

    // Ben applies ordered synthetic personal layers (workstation + focus) and checks provenance,
    // whole-value list replacement, inheritance, and no permission grant.
    await ab(benSession, ["click", "#tab-personal"]);
    await ab(benSession, ["click", "#personal-load-example-btn"]);
    await ab(benSession, ["click", "#personal-save-btn"]);
    await waitFor(
      () => abJson(benSession, `JSON.stringify(document.getElementById("stat-personal-rev")?.textContent?.trim() === "rev 1")`),
      "Ben personal rev 1 saved",
    );
    await ab(benSession, ["click", "#tab-effective"]);
    const benEffectiveText = await ab(benSession, ["get", "text", "#effective-tbody"]);
    await shot(benSession, "04-member-effective-provenance-desktop.png");

    // Verify no permission grant via decideCall on Ben's enabled example.probe.
    const benApiState = await service.api("configuration", { session: benToken });
    const benProbeGrantCheck = decideCall(
      {
        revision: 1,
        owners: ["owner"],
        controller: {
          runtime: { platform: "linux", arch: "x64", node: "26.14.0", kiroshi: "0.1.0", hostApi: "1.0.0", backendContracts: ["1.0"] },
          reach: ["controller"],
          active: [{ pluginId: "example.probe", version: "1.0.0" }],
        },
        confirmedReach: { controller: ["controller"] },
        plugins: [
          {
            pluginId: "example.probe",
            version: "1.0.0",
            releases: [
              {
                version: "1.0.0",
                runtime: "wasm",
                requirements: { hostApi: "^1.0.0", backendContract: "1.0" },
                operations: [
                  {
                    name: "example.probe/v1/inspect",
                    pluginId: "example.probe",
                    version: "1.0.0",
                    access: ["thread.read"],
                    thread: "none",
                    input: { type: "object" },
                    result: { type: "object" },
                  },
                ],
              },
            ],
          },
        ],
        policies: [],
        bindings: [],
        agents: [],
        pairings: [],
        sessions: [],
      },
      {
        kind: "user",
        userId: benApiState.body.user.userId,
        authentication: "ok",
        enabled: Object.values(benApiState.body.effective.plugins)
          .filter((p) => p.enabled)
          .map((p) => p.pluginId),
        grants: {},
        pairings: [],
      },
      { callId: "live-grant-check", operation: "example.probe/v1/inspect", target: { kind: "controller" }, input: {} },
      { apiVersion: "1.0" },
    );

    record(
      "member_personal_layers_provenance_whole_list_and_no_grant",
      benEffectiveText.includes('["urgent"]') &&
        !benEffectiveText.includes('"local"') &&
        benEffectiveText.includes("Focus mode · personal rev 1") &&
        benEffectiveText.includes("Workstation defaults · personal rev 1") &&
        benEffectiveText.includes("Team base · rev 1") &&
        benEffectiveText.includes("Grants: none (enabling grants none)") &&
        benEffectiveText.includes("Targets: none (managed by policies)") &&
        benProbeGrantCheck.outcome === "error" &&
        benProbeGrantCheck.error.code === "denied" &&
        benProbeGrantCheck.error.reason === "grant_missing",
      {
        tagsEffective: benApiState.body.effective.plugins["example.notes"].settings.tags,
        probeEnabled: benApiState.body.effective.plugins["example.probe"].enabled,
        decideCallOutcome: benProbeGrantCheck.error,
      },
    );

    // 5. Two-session isolation: Ana signs out & signs in fresh (pinning base rev 1), disables example.notes
    // in Ana's personal layer -> Ben's session stays completely unaffected.
    await ab(anaSession, ["click", "#sign-out-btn"]);
    await waitFor(() => abJson(anaSession, `JSON.stringify(!document.getElementById("signin-view")?.hidden)`), "Ana signed out");
    await uiSignIn(anaSession, service.origin, provider, ANA);
    await ab(anaSession, ["click", "#tab-personal"]);
    await ab(anaSession, ["click", "#personal-add-layer-btn"]);
    await ab(anaSession, ["fill", "#personal-layer-id", "ana-quiet"]);
    await ab(anaSession, ["fill", "#personal-layer-name", "Ana quiet"]);
    await abJson(
      anaSession,
      `JSON.stringify((() => {
        document.getElementById("personal-layer-plugins").value = JSON.stringify({ "example.notes": { enabled: false } }, null, 2);
        return true;
      })())`,
    );
    await ab(anaSession, ["click", "#personal-layer-editor button[type='submit']"]);
    await ab(anaSession, ["click", "#personal-save-btn"]);
    await waitFor(
      () => abJson(anaSession, `JSON.stringify(document.getElementById("stat-personal-rev")?.textContent?.trim() === "rev 1")`),
      "Ana personal rev 1 saved",
    );
    await ab(anaSession, ["click", "#tab-effective"]);
    const anaEffectiveText = await ab(anaSession, ["get", "text", "#effective-tbody"]);

    await ab(benSession, ["click", "#refresh-btn"]);
    await waitFor(
      () => abJson(benSession, `JSON.stringify(document.getElementById("effective-tbody")?.textContent?.includes("Focus mode"))`),
      "Ben refreshed effective view",
    );
    const benAfterAnaText = await ab(benSession, ["get", "text", "#effective-tbody"]);
    record(
      "two_session_isolation",
      anaEffectiveText.includes("Disabled (false)") &&
        anaEffectiveText.includes("Ana quiet · personal rev 1") &&
        !benAfterAnaText.includes("Ana quiet") &&
        benAfterAnaText.includes("Enabled (true)"),
      "Ana disabling example.notes affects only Ana; Ben's effective configuration and personal layers are untouched.",
    );

    // 6. Owner publishes Tightened Base v2 -> Ben's existing session stays on rev 1 with pending banner;
    // Ben signs in again -> conflict detected, rolled back to rev 1 with visible conflict details;
    // Ben resolves conflict in personal layer -> advances cleanly to rev 2!
    await ab(anaSession, ["click", "#tab-base"]);
    await ab(anaSession, ["click", "#base-load-v2-btn"]);
    await ab(anaSession, ["click", "#base-publish-btn"]);
    await waitFor(
      () => abJson(anaSession, `JSON.stringify(document.getElementById("stat-latest-base")?.textContent?.trim() === "rev 2")`),
      "base rev 2 published",
    );

    await ab(benSession, ["click", "#refresh-btn"]);
    const benPendingState = await waitFor(
      () =>
        abJson(
          benSession,
          `JSON.stringify((() => {
            const banner = document.getElementById("pending-update-banner");
            if (!banner || banner.hidden) return null;
            return {
              active: document.getElementById("stat-active-base")?.textContent?.trim(),
              latest: document.getElementById("stat-latest-base")?.textContent?.trim(),
              pendingText: document.getElementById("pending-update-text")?.textContent?.trim(),
              pendingConflicts: [...document.querySelectorAll("#pending-conflicts-list li")].map((li) => li.textContent)
            };
          })())`,
        ),
      "Ben pending update banner",
    );
    await shot(benSession, "05-member-pending-update-banner.png");
    record(
      "published_revision_timing_and_pending_preview",
      benPendingState.active === "rev 1" && benPendingState.latest === "rev 2" && benPendingState.pendingConflicts.length === 2,
      benPendingState,
    );

    // Ben signs out and signs in again -> triggers combined validation against rev 2 -> rollback to rev 1 with visible conflicts!
    await ab(benSession, ["click", "#sign-out-btn"]);
    await waitFor(() => abJson(benSession, `JSON.stringify(!document.getElementById("signin-view")?.hidden)`), "Ben signed out");
    await uiSignIn(benSession, service.origin, provider, BEN);
    const benRollbackState = await waitFor(
      () =>
        abJson(
          benSession,
          `JSON.stringify((() => {
            const banner = document.getElementById("rollback-banner");
            if (!banner || banner.hidden) return null;
            return {
              active: document.getElementById("stat-active-base")?.textContent?.trim(),
              latest: document.getElementById("stat-latest-base")?.textContent?.trim(),
              conflictCount: document.getElementById("stat-conflicts")?.textContent?.trim(),
              conflicts: [...document.querySelectorAll("#rollback-conflicts-list li")].map((li) => li.textContent)
            };
          })())`,
        ),
      "Ben rollback banner on next sign-in",
    );
    await shot(benSession, "06-member-conflict-rollback.png");
    record(
      "next_signin_conflict_rollback_visible_details",
      benRollbackState.active === "rev 1" &&
        benRollbackState.latest === "rev 2" &&
        benRollbackState.conflictCount === "2" &&
        benRollbackState.conflicts.some((c) => c.includes("workstation") && c.includes("defaultFormat") && c.includes("allowedFormats")) &&
        benRollbackState.conflicts.some((c) => c.includes("workstation") && c.includes("maxItems") && c.includes("maxItemsLimit")),
      benRollbackState,
    );

    // Ben fixes workstation layer to conform to base rev 2 -> advances immediately to rev 2!
    await ab(benSession, ["click", "#goto-personal-btn"]);
    await ab(benSession, ["click", 'button[aria-label="Edit layer Workstation defaults"]']);
    await abJson(
      benSession,
      `JSON.stringify((() => {
        document.getElementById("personal-layer-plugins").value = JSON.stringify({
          "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: 12, tags: ["local"] } },
          "example.probe": { enabled: true, settings: { verbosity: "verbose" } }
        }, null, 2);
        return true;
      })())`,
    );
    await ab(benSession, ["click", "#personal-layer-editor button[type='submit']"]);
    await ab(benSession, ["click", "#personal-save-btn"]);
    await waitFor(
      () =>
        abJson(
          benSession,
          `JSON.stringify(document.getElementById("stat-active-base")?.textContent?.trim() === "rev 2" && document.getElementById("stat-conflicts")?.textContent?.trim() === "0")`,
        ),
      "Ben resolved conflict and adopted base rev 2",
    );
    await ab(benSession, ["click", "#tab-effective"]);
    await shot(benSession, "07-member-resolved-v2.png");
    const benResolvedText = await ab(benSession, ["get", "text", "#effective-tbody"]);
    record(
      "conflict_resolution_adopts_base_v2",
      benResolvedText.includes("Team base · rev 2") && benResolvedText.includes("12") && benResolvedText.includes('["urgent"]'),
      "After fixing conflicting settings in workstation layer, Ben immediately adopted base rev 2 with 0 conflicts.",
    );

    // 7. Optimistic revision conflict in Owner UI (stale expectedRevision 1 while latest is 2).
    await abJson(
      anaSession,
      `JSON.stringify((() => {
        document.getElementById("base-expected-rev").value = "1";
        return true;
      })())`,
    );
    await ab(anaSession, ["click", "#base-publish-btn"]);
    const staleBaseUi = await waitFor(
      () =>
        abJson(
          anaSession,
          `JSON.stringify((() => {
            const box = document.getElementById("base-error-box");
            if (!box || box.hidden) return null;
            return {
              title: document.getElementById("base-error-title")?.textContent?.trim(),
              reloadVisible: !document.getElementById("base-reload-latest-btn")?.hidden,
              latest: document.getElementById("stat-latest-base")?.textContent?.trim()
            };
          })())`,
        ),
      "stale revision conflict banner",
    );
    record(
      "optimistic_revision_conflict_ui",
      staleBaseUi.title === "Base revision conflict" && staleBaseUi.reloadVisible && staleBaseUi.latest === "rev 2",
      staleBaseUi,
    );

    // 8. Responsive mobile check (390x844), keyboard tab navigation, zero browser errors, and final stock check.
    await ab(benSession, ["focus", "#tab-effective"]);
    await ab(benSession, ["press", "ArrowRight"]);
    const kbTabState = await abJson(
      benSession,
      `JSON.stringify({
        activeId: document.activeElement?.id,
        personalSelected: document.getElementById("tab-personal")?.getAttribute("aria-selected"),
        personalVisible: !document.getElementById("panel-personal")?.hidden
      })`,
    );
    await ab(benSession, ["press", "ArrowLeft"]);
    await ab(benSession, ["set", "viewport", "390", "844"]);
    await new Promise((done) => setTimeout(done, 150));
    const mobileOverflow = await abJson(
      benSession,
      `JSON.stringify({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        pendingBannerDisplay: getComputedStyle(document.getElementById("pending-update-banner")).display,
        rollbackBannerDisplay: getComputedStyle(document.getElementById("rollback-banner")).display
      })`,
    );
    await shot(benSession, "08-member-effective-mobile.png");

    const anaErrors = await ab(anaSession, ["errors"]);
    const benErrors = await ab(benSession, ["errors"]);
    const finalAsset = await fetchAsset(service.origin, "/kiroshi-config.json", watch.identity);
    record(
      "keyboard_responsive_zero_errors_and_final_stock",
      kbTabState.activeId === "tab-personal" &&
        kbTabState.personalSelected === "true" &&
        kbTabState.personalVisible &&
        mobileOverflow.scrollWidth <= mobileOverflow.clientWidth &&
        mobileOverflow.pendingBannerDisplay === "none" &&
        mobileOverflow.rollbackBannerDisplay === "none" &&
        (anaErrors === "" || anaErrors.includes("No errors")) &&
        (benErrors === "" || benErrors.includes("No errors")) &&
        finalAsset.status === 200,
      { kbTabState, mobileOverflow, anaErrors, benErrors, finalAssetStatus: finalAsset.status },
    );

    report.completed = true;
    report.status = "passed";
  } finally {
    report.finishedAt = new Date().toISOString();
    try {
      await ab(anaSession, ["close"]);
    } catch {}
    try {
      await ab(benSession, ["close"]);
    } catch {}
    if (watch) watch.close();
    if (service) await service.stop();
    if (provider) await provider.close();
    rmSync(scratch, { recursive: true, force: true });

    writeFileSync(join(out, "results.json"), `${JSON.stringify(report, null, 2)}\n`);
    const lines = [
      `# Layered configuration live check`,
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

  if (!report.completed || report.status !== "passed") {
    process.exit(1);
  }
  console.log(`\nALL ${report.checks.length} LIVE CHECKS PASSED. Evidence written to ${out}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
