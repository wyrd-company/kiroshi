// A rejected key can return to the queue, never directly to service.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { world } from "./support/adding.mjs";
import { waitFor } from "./support/policy-helpers.mjs";

test("an owner lets a rejected Agent ask again, approves it separately and removes it offline for good", async (t) => {
  const here = await world(t);
  const controller = await here.start();
  const session = await here.session(controller, "owner-1", "Ana");
  const member = await here.session(controller, "user-2", "Ben");
  const { agent, agentId } = await here.waiting(controller, "a", { backoffBaseMs: 30, rejectedRetryMs: 250 });
  const request = (session) => controller.api(`controller/rejected/${agentId}`, { method: "POST", session });
  const list = async () => (await controller.api("controller/rejected", { session })).body.requests;
  const state = async () => (await controller.v1("agents", { session })).body.agents[0];
  const remove = (revision) => controller.api(`controller/remove-server/${agentId}`, { method: "POST", session, body: { revision } });
  const revoke = async () => remove((await controller.v1("agents", { session })).body.revision);
  const approval = `controller/agent-approval/${agentId}`;
  assert.equal((await request(session)).status, 409);
  const rejection = await revoke();
  assert.equal(rejection.status, 200, JSON.stringify(rejection.body));
  await waitFor(() => agent.status().lastAuthReason === "rejected", { label: "the Agent hears the rejection" });
  assert.equal((await request(member)).status, 403);
  assert.equal((await controller.api("controller/rejected", { session: member })).status, 403);
  assert.equal((await list())[0].waiting, false);
  assert.equal((await controller.api(approval, { session })).status, 409);
  assert.equal((await request(session)).status, 200);
  await waitFor(async () => (await state()).state === "pending", { label: "the Agent asks again by itself" });
  assert.deepEqual(await list(), []);
  assert.equal(agent.status().reconciled, false);
  const { fingerprint, revision, exposure } = (await controller.api(approval, { session })).body;
  assert.equal(fingerprint, agent.identity.fingerprint);
  assert.equal((await controller.api(approval, { method: "POST", session, body: { revision, exposure } })).status, 200);
  await waitFor(() => agent.status().reconciled, { label: "the approved Agent connects" });
  await here.stop(agent);
  await waitFor(async () => !(await state()).connected, { label: "the server is offline" });
  assert.equal((await remove(revision)).status, 409, "a stale rejection cannot remove an approved server");
  assert.equal((await revoke()).status, 200);
  assert.equal((await request(session)).status, 409);
  assert.deepEqual(await list(), []);
  assert.equal((await state()).state, "revoked");
  const { agent: returning } = await here.waiting(controller, "a");
  await waitFor(() => returning.status().revoked && returning.status().lastAuthReason === "revoked", { label: "the removed server is refused on reconnect" });
  await here.stop(returning);
  // Forget the enrollment but keep the key. A new request must still be refused.
  rmSync(join(here.scratch, "waiting-a", "identity.json"));
  await assert.rejects(here.waiting(controller, "a"), { code: "enrollment_refused", reason: "key_revoked" });
  assert.equal((await state()).state, "revoked");
  const { history } = (await controller.api("controller/history", { session })).body;
  assert.deepEqual(history.map(({ kind }) => kind), ["agent.revoke", "agent.approve", "agent.retry", "agent.reject"]);
});
