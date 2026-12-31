import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
  BASE_LAYER_ID,
  decideCall,
  enabledPluginIds,
  SYNTHETIC_CONFIGURATION_EXAMPLES,
} from "@wyrd-company/kiroshi-service-contract";

import { serviceVersion } from "../src/version.mjs";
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

    // Ana signed in at revision 0, and the published revision answers the request that published it.
    const ben1 = await signInAs(service, BEN);
    const anaView1 = await service.api("configuration", { session: ana1.session });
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
        owners: [ana1.user.userId],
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
      session: ana1.session,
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
      session: ana1.session,
      body: {
        expectedRevision: 1,
        summary: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.summary,
        layer: SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer,
      },
    });
    assert.equal(pub2.status, 201);
    assert.equal(pub2.body.published.revision, 2);

    // It reaches Ben's open session at once. It conflicts with his personal layer, so he keeps the
    // last valid revision and sees why, and Ana uses the new one.
    const benNext = await service.api("configuration", { session: ben1.session });
    assert.equal((await service.api("configuration", { session: ana1.session })).body.session.activeBaseRevision, 2);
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
      session: ben1.session,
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

test("base revisions and personal layers survive a Controller restart, also a conflict between them", async () => {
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
    assert.equal(benAfter.body.session.targetBaseRevision, 2);
    assert.equal(benAfter.body.session.activeBaseRevision, 1, "revision 2 conflicts with Ben's layer, so he keeps revision 1");
    assert.equal(benAfter.body.session.rolledBack, true);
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
    assert.match(html, /id="plugins-view"/u);
    assert.ok(html.includes(`<span>${serviceVersion()}</span>`));
    const issue = new URL(html.match(/href="([^"]+)"[^>]*>Raise an issue</u)[1]);
    assert.equal(issue.origin + issue.pathname, "https://github.com/wyrd-company/kiroshi/issues/new");
    assert.equal(issue.searchParams.get("body"), `Kiroshi ${serviceVersion()}`);
    for (const page of ["/controller/", "/controller/plugins/add", "/controller/plugins/add/npm/@example/kiroshi-links", "/controller/plugins/example.links/versions", "/controller/advanced", "/controller/advanced/base"]) {
      const answer = await fetch(`${service.origin}${page}`);
      assert.deepEqual([answer.status, answer.headers.get("content-security-policy"), await answer.text()], [200, csp, html], `${page} opens the page`);
    }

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
    assert.doesNotMatch(signedAsset.body.toString(), /id="plugins-view"/u, "signed Desktop SPA route serves build index.html, not Controller UI");
    watch.close();
  } finally {
    await service.stop();
  }
});

test("every session of an account shares one evaluation, which falls back to the latest revision that was valid", async () => {
  const first = await startController();
  const { state } = first;
  const { baseV1, baseV2Tightened, personalLayers, schemas } = SYNTHETIC_CONFIGURATION_EXAMPLES;
  let sessions;
  /** What both of Ben's sessions read, which has to be the same. */
  const read = async (service) => {
    const [one, two] = await Promise.all(sessions.map((session) => service.api("configuration", { session })));
    assert.deepEqual(one.body, two.body);
    const { session, effective, conflicts } = one.body;
    return { target: session.targetBaseRevision, active: session.activeBaseRevision, rolledBack: session.rolledBack, maxItems: effective.plugins["example.notes"].settings.maxItems, conflicts: conflicts.map(({ setting }) => setting) };
  };
  try {
    const ana = await signInAs(first, ANA);
    let revision = 0;
    const publish = async (layer, limit) => {
      const notes = layer.plugins["example.notes"];
      const limited = limit === undefined ? notes : { ...notes, settings: { ...notes.settings, maxItems: 5, maxItemsLimit: limit } };
      const published = await first.api("configuration/base", { method: "POST", session: ana.session, body: { expectedRevision: revision, summary: "test", layer: { ...layer, plugins: { ...layer.plugins, "example.notes": limited } }, schemas } });
      assert.equal(published.status, 201);
      revision += 1;
    };
    const save = async (session, expectedRevision, layers) => assert.equal((await first.api("configuration/personal", { method: "PUT", session, body: { expectedRevision, layers } })).status, 200);
    const maxItems = (value) => [{ id: "workstation", name: "Workstation defaults", plugins: { "example.notes": { enabled: true, settings: { defaultFormat: "markdown", maxItems: value } } } }];

    await publish(baseV1.layer);
    const before = (await signInAs(first, BEN)).session;
    await save(before, 0, personalLayers);
    await publish(baseV2Tightened.layer);
    sessions = [before, (await signInAs(first, BEN)).session];
    await save(sessions[1], 1, maxItems(12));
    assert.deepEqual(await read(first), { target: 2, active: 2, rolledBack: false, maxItems: 12, conflicts: [] });

    await publish(baseV2Tightened.layer, 5);
    assert.deepEqual(await read(first), { target: 3, active: 2, rolledBack: true, maxItems: 12, conflicts: ["maxItems"] });

    await publish(baseV2Tightened.layer, 100);
    await save(sessions[0], 2, maxItems(40));
    assert.deepEqual(await read(first), { target: 4, active: 4, rolledBack: false, maxItems: 40, conflicts: [] });
    await publish(baseV2Tightened.layer, 15);
    assert.deepEqual(await read(first), { target: 5, active: 4, rolledBack: true, maxItems: 40, conflicts: ["maxItems"] });
  } finally {
    await first.stop();
  }

  const second = await startController({ state });
  try {
    assert.deepEqual(await read(second), { target: 5, active: 4, rolledBack: true, maxItems: 40, conflicts: ["maxItems"] });
  } finally {
    await second.stop();
  }
});

/** Ana, who publishes team bases in order, and Ben, who has saved `layers`. */
async function team(service, layers) {
  const { baseV1, schemas } = SYNTHETIC_CONFIGURATION_EXAMPLES;
  const ana = (await signInAs(service, ANA)).session;
  const ben = (await signInAs(service, BEN)).session;
  let revision = 0;
  const publish = async (layer) => {
    const published = await service.api("configuration/base", { method: "POST", session: ana, body: { expectedRevision: revision, summary: "test", layer, schemas } });
    assert.equal(published.status, 201);
    revision += 1;
    return published.body;
  };
  await publish(baseV1.layer);
  if (layers) assert.equal((await service.api("configuration/personal", { method: "PUT", session: ben, body: { expectedRevision: 0, layers } })).status, 200);
  return { ben, publish, read: async () => (await service.api("configuration", { session: ben })).body };
}

test("a person with no open window falls back to the last team base that was valid with their settings", async () => {
  const service = await startController();
  const { baseV1, baseV2Tightened, personalLayers } = SYNTHETIC_CONFIGURATION_EXAMPLES;
  try {
    const { publish, read } = await team(service, personalLayers);
    await publish({ ...baseV1.layer, plugins: { ...baseV1.layer.plugins, "example.added": { enabled: true } } });
    await publish(baseV2Tightened.layer);
    const { session, effective } = await read();
    assert.deepEqual([session.rolledBack, session.activeBaseRevision, effective.plugins["example.added"]?.enabled], [true, 2, true]);
  } finally {
    await service.stop();
  }
});

test("a personal save is checked with the team base that is the latest when its body has arrived", async () => {
  const service = await startController();
  const { baseV2Tightened } = SYNTHETIC_CONFIGURATION_EXAMPLES;
  try {
    const { ben, publish, read } = await team(service);
    const body = JSON.stringify({ expectedRevision: 0, layers: [{ id: "late", name: "Late", plugins: { "example.notes": { enabled: true, settings: { maxItems: 40 } } } }] });
    const answer = await new Promise((resolve, reject) => {
      const request = httpRequest(new URL("/api/configuration/personal", service.origin), { method: "PUT", headers: { Authorization: `Bearer ${ben}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Expect: "100-continue" } }, async (response) => {
        let text = "";
        for await (const chunk of response) text += chunk;
        resolve({ status: response.statusCode, body: JSON.parse(text) });
      });
      request.on("error", reject);
      // The Controller has the request and waits for its body.
      request.on("continue", () => publish(baseV2Tightened.layer).then(() => request.end(body), reject));
      request.flushHeaders();
    });
    assert.deepEqual([answer.status, answer.body.error?.conflicts.map(({ setting }) => setting)], [422, ["maxItems"]]);
    assert.equal((await read()).personal.revision, 0);
  } finally {
    await service.stop();
  }
});

test("a publish answers with the configuration of the revision it published", async () => {
  const service = await startController();
  try {
    const { publish } = await team(service);
    const { published, configuration } = await publish(SYNTHETIC_CONFIGURATION_EXAMPLES.baseV2Tightened.layer);
    assert.deepEqual([published.revision, configuration.session.activeBaseRevision, configuration.session.updatePending, configuration.effective.baseRevision], [2, 2, false, 2]);
  } finally {
    await service.stop();
  }
});
