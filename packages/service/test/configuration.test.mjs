import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
  BASE_LAYER_ID,
  decideCall,
  enabledPluginIds,
  SYNTHETIC_CONFIGURATION_EXAMPLES,
} from "@wyrd-company/kiroshi-service-contract";

import { fetchAsset, openWatch } from "./support/desktop.mjs";
import { freePort, signIn, startSignedIn } from "./support/extensions.mjs";
import { startProvider } from "./support/oidc-provider.mjs";

const scratch = mkdtempSync(join(tmpdir(), "kiroshi-service-config-"));
let provider;

before(async () => {
  provider = await startProvider({
    clients: {
      "kiroshi-personal": { redirectUris: [] },
    },
  });
});

after(async () => {
  await provider.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function startController(options = {}) {
  const port = options.port ?? (await freePort());
  provider.clients["kiroshi-personal"].redirectUris.push(`http://127.0.0.1:${port}/oauth/callback`);
  const { port: _port, ...rest } = options;
  return startSignedIn({
    scratch,
    provider,
    port,
    options: { owners: JSON.stringify(["ana-owner"]), ...rest },
  });
}

async function signInAs(service, user) {
  provider.state.user = user;
  const { done } = await signIn(service, provider);
  assert.equal(done.status, 200);
  return done.body;
}

const ANA = { sub: "ana-owner", name: "Ana Owner", email: "ana@example.invalid" };
const BEN = { sub: "ben-member", name: "Ben Member", email: "ben@example.invalid" };

test("owner publishes base revisions, non-owner is refused, and invalid revisions roll back keeping the last valid revision", async () => {
  const service = await startController();
  try {
    // Stock Desktop signed frontend assets remain usable without any Kiroshi sign-in.
    const watch = await openWatch(service.origin);
    assert.ok(watch);
    assert.equal((await fetchAsset(service.origin, "/", watch.identity, { accept: "text/html" })).status, 200);

    // Unauthenticated configuration call is rejected.
    const unauth = await service.api("configuration");
    assert.equal(unauth.status, 401);

    const ana = await signInAs(service, ANA);
    const ben = await signInAs(service, BEN);
    assert.equal(ana.user.owner, true);
    assert.equal(ben.user.owner, false);

    // Non-owner cannot publish base configuration.
    const forbidden = await service.api("configuration/base", {
      method: "POST",
      session: ben.session,
      body: {
        expectedRevision: 0,
        summary: "Unauthorized publish",
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
    });
    assert.deepEqual([forbidden.status, forbidden.body.error.code, forbidden.body.error.reason], [403, "denied", "not_owner"]);

    // Owner publishes base revision 1.
    const pub1 = await service.api("configuration/base", {
      method: "POST",
      session: ana.session,
      body: {
        expectedRevision: 0,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
    });
    assert.equal(pub1.status, 201);
    assert.equal(pub1.body.published.revision, 1);
    assert.equal(pub1.body.published.publishedBy.userId, ana.user.userId);

    // Invalid base revision (missing explicit boolean `enabled`) is rejected with visible conflict details and rolls back to revision 1.
    const invalidPub = await service.api("configuration/base", {
      method: "POST",
      session: ana.session,
      body: {
        expectedRevision: 1,
        summary: "Broken base without enabled boolean",
        layer: {
          id: BASE_LAYER_ID,
          name: "Team base",
          plugins: {
            "example.notes": { settings: { maxItems: 10 } },
          },
        },
      },
    });
    assert.equal(invalidPub.status, 422);
    assert.equal(invalidPub.body.error.code, "invalid_configuration");
    assert.equal(invalidPub.body.error.keptRevision, 1);
    assert.equal(invalidPub.body.error.conflicts[0].code, "missing_enabled");
    assert.equal(invalidPub.body.error.conflicts[0].pluginId, "example.notes");
    assert.equal(invalidPub.body.error.conflicts[0].layerId, BASE_LAYER_ID);

    // Stale expectedRevision returns 409 revision_conflict and keeps revision 1.
    const stalePub = await service.api("configuration/base", {
      method: "POST",
      session: ana.session,
      body: {
        expectedRevision: 0,
        summary: "Stale revision",
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
      },
    });
    assert.equal(stalePub.status, 409);
    assert.equal(stalePub.body.error.code, "revision_conflict");
    assert.equal(stalePub.body.error.expectedRevision, 0);
    assert.equal(stalePub.body.error.currentRevision, 1);

    // Configuration state file is stored privately with mode 600.
    const configFile = join(service.state, "controller", "configuration.json");
    assert.equal(statSync(configFile).mode & 0o777, 0o600);
    watch.close();
  } finally {
    await service.stop();
  }
});

test("two synthetic sessions verify timing, ordered personal layers, whole-value replacement, provenance, isolation, conflict rollback, and no permission grant", async () => {
  const service = await startController();
  try {
    // Owner signs in and publishes base v1.
    const ana1 = await signInAs(service, ANA);
    const pub1 = await service.api("configuration/base", {
      method: "POST",
      session: ana1.session,
      body: {
        expectedRevision: 0,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
    });
    assert.equal(pub1.status, 201);

    // Ana's existing session (signed in at rev 0) still pins rev 0 and sees updatePending = true.
    assert.equal(pub1.body.configuration.session.pinnedBaseRevision, 0);
    assert.equal(pub1.body.configuration.session.activeBaseRevision, 0);
    assert.equal(pub1.body.configuration.session.latestBaseRevision, 1);
    assert.equal(pub1.body.configuration.session.updatePending, true);

    // Both Ana and Ben sign in fresh after rev 1 -> both pin base revision 1.
    const ana2 = await signInAs(service, ANA);
    const ben1 = await signInAs(service, BEN);

    const anaView1 = await service.api("configuration", { session: ana2.session });
    const benView1 = await service.api("configuration", { session: ben1.session });
    assert.equal(anaView1.body.session.activeBaseRevision, 1);
    assert.equal(benView1.body.session.activeBaseRevision, 1);
    assert.equal(benView1.body.effective.plugins["example.notes"].enabled, true);
    assert.equal(benView1.body.effective.plugins["example.probe"].enabled, false);

    // Ben applies two ordered personal layers immediately:
    // - workstation: overrides defaultFormat -> "plain", maxItems -> 40, tags -> ["local", "review"], enables example.probe
    // - focus: replaces tags wholesale -> ["urgent"] (not merged!), keeps inherited defaultFormat & maxItems
    const benUpdate = await service.api("configuration/personal", {
      method: "PUT",
      session: ben1.session,
      body: {
        expectedRevision: 0,
        layers: SYNTHETIC_CONFIGURATION_EXAMPLES.personalLayers,
      },
    });
    assert.equal(benUpdate.status, 200);
    const benEff = benUpdate.body.configuration.effective;
    assert.equal(benEff.plugins["example.notes"].enabled, true);
    assert.equal(benEff.plugins["example.notes"].provenance.enabled.layerId, "focus");
    assert.equal(benEff.plugins["example.notes"].settings.defaultFormat, "plain");
    assert.equal(benEff.plugins["example.notes"].provenance.settings.defaultFormat.layerId, "workstation");
    assert.equal(benEff.plugins["example.notes"].settings.strictMode, false);
    assert.equal(benEff.plugins["example.notes"].provenance.settings.strictMode.layerId, BASE_LAYER_ID);
    assert.deepEqual(benEff.plugins["example.notes"].settings.tags, ["urgent"]);
    assert.equal(benEff.plugins["example.notes"].provenance.settings.tags.layerId, "focus");
    assert.equal(benEff.plugins["example.probe"].enabled, true);
    assert.equal(benEff.plugins["example.probe"].provenance.enabled.layerId, "workstation");
    assert.deepEqual(benEff.plugins["example.probe"].settings.checks, ["status", "latency"]);
    assert.equal(benEff.plugins["example.probe"].provenance.settings.checks.layerId, BASE_LAYER_ID);

    // Enabling example.probe for Ben NEVER grants permission or assigns targets.
    assert.deepEqual(benEff.plugins["example.probe"].grants, []);
    assert.deepEqual(benEff.plugins["example.probe"].assignedTargets, []);
    const probeDecision = decideCall(
      {
        revision: 1,
        owners: [ana2.user.userId],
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
        userId: ben1.user.userId,
        authentication: "ok",
        enabled: enabledPluginIds(benEff),
        grants: {},
        pairings: [],
      },
      { callId: "call-1", operation: "example.probe/v1/inspect", target: { kind: "controller" }, input: {} },
      { apiVersion: "1.0" },
    );
    assert.equal(probeDecision.outcome, "error");
    assert.equal(probeDecision.error.code, "denied");
    assert.equal(probeDecision.error.reason, "grant_missing");

    // Isolation check: Ana's session is completely unaffected by Ben's personal layers,
    // and Ana disabling example.notes in Ana's personal layer leaves Ben's session untouched.
    const anaDisable = await service.api("configuration/personal", {
      method: "PUT",
      session: ana2.session,
      body: {
        expectedRevision: 0,
        layers: [{ id: "ana-mute", name: "Ana mute", plugins: { "example.notes": { enabled: false } } }],
      },
    });
    assert.equal(anaDisable.status, 200);
    assert.equal(anaDisable.body.configuration.effective.plugins["example.notes"].enabled, false);
    assert.equal(anaDisable.body.configuration.effective.plugins["example.probe"].enabled, false);

    const benAfterAna = await service.api("configuration", { session: ben1.session });
    assert.equal(benAfterAna.body.effective.plugins["example.notes"].enabled, true);
    assert.equal(benAfterAna.body.effective.plugins["example.probe"].enabled, true);
    assert.deepEqual(benAfterAna.body.personal.layers.map((l) => l.id), ["workstation", "focus"]);

    // Invalid personal update (exceeds base maxItemsLimit: 50) is rejected and rolls back to Ben's personal rev 1.
    const benInvalid = await service.api("configuration/personal", {
      method: "PUT",
      session: ben1.session,
      body: {
        expectedRevision: 1,
        layers: [{ id: "too-high", name: "Too high", plugins: { "example.notes": { enabled: true, settings: { maxItems: 99 } } } }],
      },
    });
    assert.equal(benInvalid.status, 422);
    assert.equal(benInvalid.body.error.keptRevision, 1);
    assert.equal(benInvalid.body.error.conflicts[0].code, "constraint_violation");
    assert.equal(benInvalid.body.error.conflicts[0].layerId, "too-high");
    assert.equal(benInvalid.body.error.conflicts[0].relatedLayerId, BASE_LAYER_ID);
    assert.equal(benInvalid.body.error.conflicts[0].relatedSetting, "maxItemsLimit");

    // Owner publishes base revision 2 tightening allowedFormats -> ["markdown"] and maxItemsLimit -> 15.
    const pub2 = await service.api("configuration/base", {
      method: "POST",
      session: ana2.session,
      body: {
        expectedRevision: 1,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer,
      },
    });
    assert.equal(pub2.status, 201);
    assert.equal(pub2.body.published.revision, 2);

    // Timing check: Ben's existing session stays on base rev 1 until next sign-in and shows pending update + pending conflicts.
    const benExisting = await service.api("configuration", { session: ben1.session });
    assert.equal(benExisting.body.session.activeBaseRevision, 1);
    assert.equal(benExisting.body.session.latestBaseRevision, 2);
    assert.equal(benExisting.body.session.updatePending, true);
    assert.equal(benExisting.body.session.rolledBack, false);
    assert.equal(benExisting.body.conflicts.length, 0);
    assert.equal(benExisting.body.pendingConflicts.length, 2);

    // Next sign-in for Ben: new session targets rev 2, detects conflict with Ben's personal layer,
    // rolls back Ben's active effective config to last valid rev 1, and shows visible conflict details.
    const ben2 = await signInAs(service, BEN);
    const benNext = await service.api("configuration", { session: ben2.session });
    assert.equal(benNext.body.session.pinnedBaseRevision, 2);
    assert.equal(benNext.body.session.targetBaseRevision, 2);
    assert.equal(benNext.body.session.activeBaseRevision, 1);
    assert.equal(benNext.body.session.rolledBack, true);
    assert.equal(benNext.body.effective.baseRevision, 1);
    assert.equal(benNext.body.conflicts.length, 2);
    assert.ok(benNext.body.conflicts.some((c) => c.layerId === "workstation" && c.setting === "defaultFormat" && c.relatedSetting === "allowedFormats"));
    assert.ok(benNext.body.conflicts.some((c) => c.layerId === "workstation" && c.setting === "maxItems" && c.relatedSetting === "maxItemsLimit"));

    // Ben resolves the conflict in his personal layer -> immediately applies and advances to base revision 2!
    const benFixed = await service.api("configuration/personal", {
      method: "PUT",
      session: ben2.session,
      body: {
        expectedRevision: 1,
        layers: [
          {
            id: "workstation",
            name: "Workstation defaults",
            plugins: {
              "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: 12, tags: ["local"] } },
              "example.probe": { enabled: true, settings: { verbosity: "verbose" } },
            },
          },
          {
            id: "focus",
            name: "Focus mode",
            plugins: {
              "example.notes": { enabled: true, settings: { tags: ["urgent"] } },
            },
          },
        ],
      },
    });
    assert.equal(benFixed.status, 200);
    assert.equal(benFixed.body.configuration.session.activeBaseRevision, 2);
    assert.equal(benFixed.body.configuration.session.rolledBack, false);
    assert.equal(benFixed.body.configuration.conflicts.length, 0);
    assert.equal(benFixed.body.configuration.effective.plugins["example.notes"].settings.maxItems, 12);
    assert.equal(benFixed.body.configuration.effective.plugins["example.notes"].settings.strictMode, true);
  } finally {
    await service.stop();
  }
});

test("base revisions, personal layers, and session base-revision pins survive a Controller restart", async () => {
  const first = await startController();
  const { state, port } = first;
  let anaSession;
  let benSession;
  try {
    const ana = await signInAs(first, ANA);
    anaSession = ana.session;
    const pub1 = await first.api("configuration/base", {
      method: "POST",
      session: anaSession,
      body: {
        expectedRevision: 0,
        summary: "Before restart",
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
    });
    assert.equal(pub1.status, 201);

    const ben = await signInAs(first, BEN);
    benSession = ben.session;
    const benSave = await first.api("configuration/personal", {
      method: "PUT",
      session: benSession,
      body: {
        expectedRevision: 0,
        layers: [SYNTHETIC_CONFIGURATION_EXAMPLES.personalLayers[0]],
      },
    });
    assert.equal(benSave.status, 200);

    // Publish rev 2 after Ben signed in so Ben's session pin (rev 1) must survive restart.
    const pub2 = await first.api("configuration/base", {
      method: "POST",
      session: anaSession,
      body: {
        expectedRevision: 1,
        summary: "Tightened after Ben signed in",
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer,
      },
    });
    assert.equal(pub2.status, 201);
  } finally {
    await first.stop();
  }

  const second = await startController({ state });
  try {
    const benAfter = await second.api("configuration", { session: benSession });
    assert.equal(benAfter.status, 200);
    assert.equal(benAfter.body.session.pinnedBaseRevision, 1, "session base pin survives restart");
    assert.equal(benAfter.body.session.activeBaseRevision, 1);
    assert.equal(benAfter.body.session.latestBaseRevision, 2);
    assert.equal(benAfter.body.session.updatePending, true);
    assert.equal(benAfter.body.personal.revision, 1);
    assert.equal(benAfter.body.effective.plugins["example.notes"].settings.defaultFormat, "plain");

    // Preview endpoint validates without persisting.
    const preview = await second.api("configuration/preview", {
      method: "POST",
      session: benSession,
      body: {
        kind: "personal",
        layers: [{ id: "bad", name: "Bad", plugins: { "example.notes": { settings: {} } } }],
      },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.valid, false);
    assert.equal(preview.body.conflicts[0].code, "missing_enabled");
    const benStill = await second.api("configuration", { session: benSession });
    assert.equal(benStill.body.personal.revision, 1);
  } finally {
    await second.stop();
  }
});

test("Controller configuration web UI serves strict CSP assets on /controller without affecting signed Desktop assets", async () => {
  const service = await startController();
  try {
    // Unsigned browser GET /controller serves the Kiroshi Controller web UI with strict security headers.
    const htmlRes = await fetch(`${service.origin}/controller`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get("content-type") ?? "", /text\/html/u);
    assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(htmlRes.headers.get("cache-control"), "no-store");
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'/u);
    assert.match(csp, /style-src 'self'/u);
    assert.match(csp, /frame-ancestors 'none'/u);
    assert.doesNotMatch(csp, /unsafe-inline/u);
    const html = await htmlRes.text();
    assert.match(html, /Kiroshi Controller/u);
    assert.match(html, /Separate from stock T3 Code Desktop/u);

    const cssRes = await fetch(`${service.origin}/controller/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/u);

    const jsRes = await fetch(`${service.origin}/controller/app.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /text\/javascript/u);

    // Unknown path under /controller returns 404; non-GET returns 405; wrong Host returns 421.
    assert.equal((await fetch(`${service.origin}/controller/missing.js`)).status, 404);
    assert.equal((await fetch(`${service.origin}/controller`, { method: "POST" })).status, 405);

    // Desktop's signed requests (with challenge header) still receive signed frontend assets even on /controller.
    const watch = await openWatch(service.origin);
    const signedAsset = await fetchAsset(service.origin, "/controller", watch.identity, { accept: "text/html" });
    assert.equal(signedAsset.status, 200);
    assert.doesNotMatch(signedAsset.body.toString(), /Kiroshi Controller/u, "signed Desktop SPA route serves build index.html, not Controller UI");
    watch.close();
  } finally {
    await service.stop();
  }
});

test("overlapping sessions for one account preserve newer rollback revision on old-session reads and never advance an old session past its pinned base", async () => {
  const first = await startController();
  const { state } = first;
  let benS1;
  let benS2;
  let benS3Relaxed;
  try {
    const ana = await signInAs(first, ANA);

    // Base rev 1: allowedFormats ["markdown", "plain", "summary"], maxItemsLimit 50.
    const pub1 = await first.api("configuration/base", {
      method: "POST",
      session: ana.session,
      body: {
        expectedRevision: 0,
        summary: "v1 defaults",
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV1.layer,
        schemas: SYNTHETIC_CONFIGURATION_EXAMPLES.schemas,
      },
    });
    assert.equal(pub1.status, 201);

    // Ben signs in at rev 1 (S1) and saves personal layers valid under rev 1.
    benS1 = await signInAs(first, BEN);
    const benP1 = await first.api("configuration/personal", {
      method: "PUT",
      session: benS1.session,
      body: { expectedRevision: 0, layers: SYNTHETIC_CONFIGURATION_EXAMPLES.personalLayers },
    });
    assert.equal(benP1.status, 200);

    // Base rev 2 tightens allowedFormats -> ["markdown"], maxItemsLimit -> 15.
    const pub2 = await first.api("configuration/base", {
      method: "POST",
      session: ana.session,
      body: {
        expectedRevision: 1,
        summary: "v2 tightened",
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer,
      },
    });
    assert.equal(pub2.status, 201);

    // Ben signs in at rev 2 (S2), fixes personal layers (maxItems: 12), and adopts rev 2.
    benS2 = await signInAs(first, BEN);
    const benP2 = await first.api("configuration/personal", {
      method: "PUT",
      session: benS2.session,
      body: {
        expectedRevision: 1,
        layers: [
          {
            id: "workstation",
            name: "Workstation defaults",
            plugins: {
              "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: 12 } },
            },
          },
        ],
      },
    });
    assert.equal(benP2.status, 200);
    assert.equal(benP2.body.configuration.session.activeBaseRevision, 2);

    // Path 2A: refreshing still-open S1 (pinned to rev 1) validates on rev 1,
    // but must NOT overwrite Ben's newer known-good rollback revision (rev 2).
    const s1Refresh = await first.api("configuration", { session: benS1.session });
    assert.equal(s1Refresh.status, 200);
    assert.equal(s1Refresh.body.session.activeBaseRevision, 1);
    assert.equal(s1Refresh.body.session.rolledBack, false);

    // Base rev 3 tightens maxItemsLimit -> 5 (conflicts with Ben's maxItems: 12).
    const pub3Tight = await first.api("configuration/base", {
      method: "POST",
      session: ana.session,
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
    assert.equal(pub3Tight.status, 201);

    // Ben signs in at rev 3 -> conflicts with rev 3 -> must fall back to rev 2 (NOT rev 1!).
    const benS3Tight = await signInAs(first, BEN);
    const s3TightView = await first.api("configuration", { session: benS3Tight.session });
    assert.equal(s3TightView.status, 200);
    assert.equal(s3TightView.body.session.targetBaseRevision, 3);
    assert.equal(s3TightView.body.session.rolledBack, true);
    assert.equal(s3TightView.body.session.activeBaseRevision, 2, "older rev 1 refresh must not regress rollback base from rev 2 to rev 1");
    assert.equal(s3TightView.body.effective.baseRevision, 2);
    assert.ok(s3TightView.body.conflicts.some((c) => c.setting === "maxItems" && c.relatedSetting === "maxItemsLimit"));

    // Path 2B: Base rev 4 relaxes maxItemsLimit -> 100.
    const pub4Relaxed = await first.api("configuration/base", {
      method: "POST",
      session: ana.session,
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
    assert.equal(pub4Relaxed.status, 201);

    // Ben signs in at rev 4 (S3Relaxed) and saves maxItems: 40 (valid under rev 4, conflicts with rev 2's limit of 15).
    benS3Relaxed = await signInAs(first, BEN);
    const benP3 = await first.api("configuration/personal", {
      method: "PUT",
      session: benS3Relaxed.session,
      body: {
        expectedRevision: 2,
        layers: [
          {
            id: "workstation",
            name: "Workstation defaults",
            plugins: {
              "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: 40 } },
            },
          },
        ],
      },
    });
    assert.equal(benP3.status, 200);
    assert.equal(benP3.body.configuration.session.activeBaseRevision, 4);
    assert.equal(benP3.body.configuration.effective.plugins["example.notes"].settings.maxItems, 40);

    // Refreshing still-open S2 (pinned to rev 2): (base rev 2 + personal maxItems: 40) conflicts.
    // Fallback MUST stay at rev 2 (its last valid snapshot with maxItems: 12) and NEVER move S2 forward to rev 4!
    const s2AfterRelaxed = await first.api("configuration", { session: benS2.session });
    assert.equal(s2AfterRelaxed.status, 200);
    assert.equal(s2AfterRelaxed.body.session.pinnedBaseRevision, 2);
    assert.equal(s2AfterRelaxed.body.session.targetBaseRevision, 2);
    assert.equal(s2AfterRelaxed.body.session.latestBaseRevision, 4);
    assert.equal(s2AfterRelaxed.body.session.updatePending, true);
    assert.equal(s2AfterRelaxed.body.session.rolledBack, true);
    assert.equal(s2AfterRelaxed.body.session.activeBaseRevision, 2, "fallback must never advance an old rev 2 session to rev 4");
    assert.equal(s2AfterRelaxed.body.effective.baseRevision, 2);
    assert.equal(s2AfterRelaxed.body.effective.plugins["example.notes"].settings.maxItems, 12);
    assert.equal(s2AfterRelaxed.body.pendingConflicts.length, 0);
    assert.ok(s2AfterRelaxed.body.conflicts.some((c) => c.setting === "maxItems" && c.relatedSetting === "maxItemsLimit"));
  } finally {
    await first.stop();
  }

  // Verify the saved validSnapshots and overlapping-session isolation survive a Controller restart.
  const second = await startController({ state });
  try {
    const s2AfterRestart = await second.api("configuration", { session: benS2.session });
    assert.equal(s2AfterRestart.status, 200);
    assert.equal(s2AfterRestart.body.session.activeBaseRevision, 2);
    assert.equal(s2AfterRestart.body.session.rolledBack, true);
    assert.equal(s2AfterRestart.body.effective.plugins["example.notes"].settings.maxItems, 12);

    const s3AfterRestart = await second.api("configuration", { session: benS3Relaxed.session });
    assert.equal(s3AfterRestart.status, 200);
    assert.equal(s3AfterRestart.body.session.activeBaseRevision, 4);
    assert.equal(s3AfterRestart.body.session.rolledBack, false);
    assert.equal(s3AfterRestart.body.effective.plugins["example.notes"].settings.maxItems, 40);
  } finally {
    await second.stop();
  }
});
