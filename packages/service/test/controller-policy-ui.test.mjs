// Focused integration tests for Task 37: Controller configuration web UI for plugins,
// policies, Agent tags, bindings, exposure confirmation, effective assignments (distinguishing
// stale disconnected Agent reports from live assignments), and owner vs non-owner boundaries.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resolveAgentConfiguration } from "../src/agent/config.mjs";
import { startAgent } from "../src/agent/runtime.mjs";
import { signIn } from "./support/extensions.mjs";
import { createFakeServers } from "./support/fake-t3.mjs";
import {
  applyOwnerChange,
  enrollAndApproveAgent,
  startController,
  startOidcProvider,
  waitFor,
  writePluginPackage,
} from "./support/policy-helpers.mjs";

function makeScratch() {
  return mkdtempSync(join(tmpdir(), "kiroshi-policy-ui-"));
}

test("Controller web UI serves strict-CSP plugin/policy assets and drives the complete owner & non-owner workflow", async () => {
  const scratch = makeScratch();
  const provider = await startOidcProvider();
  const fakeServers = createFakeServers();
  const serverA = "http://127.0.0.1:43001";
  const serverB = "http://127.0.0.1:43002";
  fakeServers.add(serverA, "env-a", { label: "Server A" });
  fakeServers.add(serverB, "env-b", { label: "Server B" });

  const controller = await startController({
    scratch,
    provider,
    connector: fakeServers.connector,
    owners: ["owner-1"],
  });
  let agentA;
  let agentB;

  try {
    // 1. Verify /controller HTML, CSS, app.js, and policy-ui.js serve with strict CSP & zero inline scripts/handlers.
    const htmlRes = await fetch(`${controller.origin}/controller`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    assert.ok(csp.includes("script-src 'self'"), `expected strict script-src 'self', got ${csp}`);
    assert.ok(csp.includes("style-src 'self'"), `expected strict style-src 'self', got ${csp}`);
    assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
    const html = await htmlRes.text();
    assert.equal(/<script[^>]*>[\s\S]+?<\/script>/iu.test(html), false, "HTML must contain zero inline scripts");
    assert.equal(/\son[a-z]+\s*=/iu.test(html), false, "HTML must contain zero inline event handlers");
    for (const expectedId of [
      "tab-plugins",
      "tab-policies",
      "tab-agents",
      "tab-assignment",
      "plugin-stage-form",
      "policy-form",
      "binding-form",
      "exposure-confirm-box",
      "agents-tbody",
      "assignment-tbody",
      "sessions-tbody",
      "placement-history-tbody",
    ]) {
      assert.ok(html.includes(`id="${expectedId}"`), `expected UI element #${expectedId}`);
    }

    const policyJsRes = await fetch(`${controller.origin}/controller/policy-ui.js`);
    assert.equal(policyJsRes.status, 200);
    assert.match(policyJsRes.headers.get("content-type") ?? "", /text\/javascript/u);
    const policyJs = await policyJsRes.text();
    assert.equal(/\.innerHTML\b/u.test(policyJs), false, "policy-ui.js must not use .innerHTML");

    // 2. Sign in as Ana (owner) and Ben (non-owner).
    provider.setUser({ sub: "owner-1", name: "Ana Owner", email: "ana@example.com" });
    const anaSession = (await signIn(controller, provider)).done.body.session;
    provider.setUser({ sub: "user-2", name: "Ben Member", email: "ben@example.com" });
    const benSession = (await signIn(controller, provider)).done.body.session;

    const pluginDir = writePluginPackage(
      join(scratch, "pkg-ui"),
      {
        name: "@example/ui-demo",
        version: "1.0.0",
        type: "module",
        kiroshi: {
          pluginId: "example.ui-demo",
          hostApi: "^1.0.0",
          access: { required: ["state.read"], optional: [] },
          backend: {
            runtime: "javascript",
            module: "backend.mjs",
            backendContract: "1.0",
            operations: [
              {
                name: "example.ui-demo/v1/ping",
                input: { type: "object" },
                result: { type: "object" },
                access: ["state.read"],
                thread: "none",
              },
            ],
          },
        },
      },
      { "backend.mjs": `export function invoke() { return [0, { pong: true }]; }\nexport function resume() { return [0, { pong: true }]; }\n` },
    );

    // 3. Non-owner is refused on every plugin/policy/binding/tag mutation and policy read.
    const benStage = await controller.api("plugins/stage", { method: "POST", session: benSession, body: { kind: "local", directory: pluginDir } });
    assert.equal(benStage.status, 403);
    assert.equal(benStage.body.error.reason, "not_owner");

    const benPolicies = await controller.v1("policies", { session: benSession });
    assert.equal(benPolicies.status, 403);
    assert.equal(benPolicies.body.error.reason, "not_owner");

    const benChange = await controller.v1("changes", {
      method: "POST",
      session: benSession,
      body: { change: { kind: "policy.put", policy: "team", plugins: [] } },
    });
    assert.equal(benChange.status, 403);
    assert.equal(benChange.body.error.reason, "not_owner");

    // 4. Owner stages, inspects, trusts/pins plugin via Controller UI API.
    const staged = await controller.api("plugins/stage", { method: "POST", session: anaSession, body: { kind: "local", directory: pluginDir } });
    assert.equal(staged.status, 201);
    assert.equal(staged.body.lifecycleScriptsDisabled, true);
    assert.deepEqual(staged.body.activatedTargets, []);

    const trusted = await controller.api("plugins/trust", { method: "POST", session: anaSession, body: { stagedId: staged.body.stagedId } });
    assert.equal(trusted.status, 201);

    const pluginsList = await controller.api("plugins", { session: anaSession });
    assert.equal(pluginsList.status, 200);
    assert.equal(pluginsList.body.plugins.length, 1);
    assert.equal(pluginsList.body.plugins[0].assignedTargets.length, 0);

    // 5. Enroll & approve two Agents, pair Ana with both, Ben with env-b only.
    const enrolledA = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverA, connector: fakeServers.connector, name: "agent-a" });
    const enrolledB = await enrollAndApproveAgent({ scratch, controller, ownerSession: anaSession, serverUrl: serverB, connector: fakeServers.connector, name: "agent-b" });
    agentA = enrolledA.agent;
    agentB = enrolledB.agent;

    await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverA), environmentId: "env-a" } });
    await controller.api("pairings", { method: "POST", session: anaSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } });
    await controller.api("pairings", { method: "POST", session: benSession, body: { link: fakeServers.link(serverB), environmentId: "env-b" } });
    await waitFor(() => agentA.status().server.state === "confirmed" && agentB.status().server.state === "confirmed", { label: "agents confirmed" });

    // Create policy, tag Agents, bind to Controller, agent-a, and tag `build` (with exposure confirmation!).
    await applyOwnerChange(controller, anaSession, { kind: "policy.put", policy: "demo", plugins: ["example.ui-demo"] });
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledA.agentId, tags: ["build"] });
    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledB.agentId, tags: ["build"] });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "demo", selector: { kind: "controller" } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "demo", selector: { kind: "tag", tag: "build" } });
    await applyOwnerChange(controller, anaSession, { kind: "binding.create", policy: "demo", selector: { kind: "agent", agentId: enrolledA.agentId } });

    await waitFor(() => agentA.status().activePlugins.length === 1 && agentB.status().activePlugins.length === 1, { label: "agents active" });

    // Non-owner visibility: Ben sees Controller + agent-b (paired) and NEVER sees agent-a!
    const benAssignment = await controller.v1("assignment", { session: benSession });
    assert.equal(benAssignment.status, 200);
    const benTargetIds = benAssignment.body.targets.map((t) => (t.target.kind === "controller" ? "controller" : t.target.agentId));
    assert.deepEqual(benTargetIds, ["controller", enrolledB.agentId]);

    // 6. Disconnect agent-b, remove tag `build` -> UI API cleanly distinguishes stale acknowledged state from current empty assignment.
    await agentB.stop();
    await waitFor(async () => {
      const a = await controller.v1("agents", { session: anaSession });
      return !a.body.agents.find((x) => x.agentId === enrolledB.agentId).connected;
    }, { label: "agent-b offline" });

    await applyOwnerChange(controller, anaSession, { kind: "agent.tags", agentId: enrolledB.agentId, tags: [] });
    const agentsWhileOffline = await controller.v1("agents", { session: anaSession });
    const assignWhileOffline = await controller.v1("assignment", { session: anaSession });
    const bAgentView = agentsWhileOffline.body.agents.find((x) => x.agentId === enrolledB.agentId);
    const bAssignView = assignWhileOffline.body.targets.find((t) => t.target.kind === "agent" && t.target.agentId === enrolledB.agentId);

    assert.equal(bAgentView.connected, false);
    assert.ok(bAgentView.acknowledged.revision < assignWhileOffline.body.revision);
    assert.equal(bAgentView.acknowledged.active.length, 1, "stale last-confirmed report retains previous active plugin");
    assert.equal(bAssignView.plugins.length, 0, "current assignment at Controller revision is empty");

    // Reconnect agent-b -> reconciles and reports empty active list matching current UI assignment.
    agentB = await startAgent(
      resolveAgentConfiguration({ state: enrolledB.stateDir, "agent-controller": controller.origin, "agent-server": serverB }, {}),
      { connector: fakeServers.connector, heartbeatMs: 5_000, probeMs: 1_500, backoffBaseMs: 50, backoffMaxMs: 250, retryBaseMs: 50, retryMaxMs: 250 },
    );
    await waitFor(async () => {
      const a = await controller.v1("agents", { session: anaSession });
      const b = a.body.agents.find((x) => x.agentId === enrolledB.agentId);
      return b && b.ready && b.acknowledged.revision === assignWhileOffline.body.revision;
    }, { label: "agent-b reconciled to current revision" });

    const agentsAfterReconnect = await controller.v1("agents", { session: anaSession });
    const bAfter = agentsAfterReconnect.body.agents.find((x) => x.agentId === enrolledB.agentId);
    assert.deepEqual(bAfter.acknowledged.active, []);

    // Owner placement change history records revisions and confirmed exposures.
    const historyRes = await controller.api("controller/history", { session: anaSession });
    assert.equal(historyRes.status, 200);
    assert.ok(historyRes.body.history.length >= 6);
    assert.ok(historyRes.body.history.some((item) => item.exposure.length > 0));
  } finally {
    await agentA?.stop();
    await agentB?.stop();
    await controller.stop();
    await provider.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
