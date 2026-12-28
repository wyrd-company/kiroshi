// The secrets that owners enter, kept in OpenBao: which version Kiroshi replaces and deletes, and what
// a failure in the middle leaves behind.
import assert from "node:assert/strict";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { createStoredSecrets } from "../src/extensions/stored-secrets.mjs";
import { OPENBAO_TOKEN, startOpenBao } from "./support/openbao.mjs";

const PLACE = "kv/kiroshi/connections/issues";

/** A connection's credential as its user keeps it: `held` is the record saved last. */
async function start(t, vault = {}) {
  const bao = await startOpenBao();
  t.after(() => bao.close());
  const logged = [];
  const open = (settings = {}) =>
    createStoredSecrets({
      vault: { address: bao.address, mount: "kv", "kv-version": 2, "write-path": "kiroshi", auth: { mode: "token", token: OPENBAO_TOKEN }, ...vault, ...settings },
      log: (event, fields) => logged.push({ event, ...fields }),
    });
  const user = {
    secrets: open(),
    held: undefined,
    async enter(entry) {
      user.held = await user.secrets.keep("connections", "issues", entry, user.held, (record) => {
        user.held = record;
      });
      if (user.held.unused) user.held = await user.secrets.retire("connections", "issues", user.held);
    },
    read: () => user.secrets.read("connections", "issues", user.held),
    remove: () => user.secrets.remove("connections", "issues", user.held),
  };
  return { bao, user, open, logged };
}

const fails = (code, reason) => (error) => {
  assert.deepEqual([error.name, error.code, error.details.reason], ["StoredSecretError", code, reason], error.message);
  assert.ok(isApiValue("ApiError", { code: error.code, message: error.message, ...error.details }));
  return true;
};

test("a secret is created, read, replaced and deleted, each time as the version Kiroshi last wrote", async (t) => {
  const { bao, user } = await start(t);
  assert.deepEqual(user.secrets.destination("connections", "issues"), { kept: "vault", mount: "kv", path: "kiroshi/connections/issues" });
  assert.deepEqual(user.secrets.destination("github"), { kept: "vault", mount: "kv", path: "kiroshi/github" });

  await user.enter({ value: "first" });
  assert.deepEqual(bao.versions(PLACE), [{ credential: "first" }]);
  assert.equal(await user.read(), "first");
  assert.ok(isApiValue("StoredSecret", user.secrets.describe(user.held)));

  await user.enter({ value: "second" });
  assert.deepEqual(bao.versions(PLACE), [{ credential: "first" }, { credential: "second" }]);

  await user.remove();
  assert.equal(bao.latest(PLACE), null);
  user.held = undefined;
  await user.enter({ value: "third" });
  assert.deepEqual(bao.latest(PLACE), { credential: "third" }, "OpenBao counts on from the deleted version");
  assert.equal(JSON.stringify(user.held).includes("third"), false, "the Controller keeps where the secret is, not the secret");
});

test("a secret that somebody else replaced is used at once, and Kiroshi neither replaces nor deletes it", async (t) => {
  const { bao, user } = await start(t);
  await user.enter({ value: "ours" });
  bao.write(PLACE, { credential: "theirs" });
  assert.equal(await user.read(), "theirs");
  await assert.rejects(user.enter({ value: "again" }), fails("refused", "secret_changed"));
  assert.equal(await user.read(), "theirs");
  await user.remove();
  assert.deepEqual(bao.versions(PLACE), [{ credential: "ours" }, { credential: "theirs" }]);

  // One that was there before Kiroshi wrote anything is no different, and one deleted by hand makes room.
  user.held = undefined;
  await assert.rejects(user.enter({ value: "ours" }), fails("refused", "secret_changed"));
  bao.deleteLatest(PLACE);
  await assert.rejects(user.secrets.read("connections", "issues", { server: bao.address, mount: "kv", path: "kiroshi/connections/issues", key: "credential" }), fails("refused", "secret_unreadable"));
  await user.enter({ value: "ours" });
  assert.equal(await user.read(), "ours");
});

test("somebody who writes at the same moment wins", async (t) => {
  const { bao, user } = await start(t);
  await user.enter({ value: "first" });
  bao.onRequest = async (method, url) => {
    if (method === "POST" && url.includes("/data/")) bao.write(PLACE, { credential: "theirs" });
  };
  await assert.rejects(user.enter({ value: "second" }), fails("refused", "secret_changed"));
  assert.equal(user.held.unused, undefined);
  assert.equal(await user.read(), "theirs");
});

test("a refused write names the path, leaves nothing behind and keeps the old secret", async (t) => {
  const { bao, user } = await start(t);
  bao.allows = (method) => method === "GET";
  await assert.rejects(user.enter({ value: "entered" }), (error) => {
    assert.match(error.message, /may only read `kv\/kiroshi\/connections\/issues`/u);
    return fails("refused", "secret_refused")(error);
  });
  assert.equal(user.held, undefined);

  bao.write("kv/team/tracker", { token: "saved by hand" });
  await user.enter({ path: "/team/tracker/", key: "token" });
  assert.equal(user.secrets.describe(user.held).path, "team/tracker");
  assert.equal(await user.read(), "saved by hand");
  await assert.rejects(user.enter({ value: "entered" }), fails("refused", "secret_refused"));
  assert.equal(await user.read(), "saved by hand");
  bao.allows = () => true;
  await user.remove();
  assert.deepEqual(bao.latest("kv/team/tracker"), { token: "saved by hand" }, "a secret that an owner named stays");
});

test("a KV version 1 mount gets no secret, whatever the configuration says about it", async (t) => {
  for (const settings of [{ mount: "old" }, { mount: "kv", "kv-version": 1 }]) {
    const { bao, user } = await start(t, settings);
    await assert.rejects(user.enter({ value: "entered" }), fails("refused", "secret_refused"));
    assert.equal(bao.requests.some((request) => request.startsWith("POST")), false);
  }
});

test("a secret that an owner names has to be there", async (t) => {
  const { bao, user } = await start(t);
  await user.enter({ value: "ours" });
  bao.write("kv/team/tracker", { token: "saved by hand" });
  for (const entry of [{ path: "team/other", key: "token" }, { path: "team/tracker", key: "other" }, { mount: "nowhere", path: "team/tracker", key: "token" }]) {
    await assert.rejects(user.enter(entry), fails("refused", "secret_unreadable"));
  }
  assert.equal(await user.read(), "ours");
  await user.enter({ path: "team/tracker", key: "token" });
  assert.equal(await user.read(), "saved by hand");
  assert.equal(bao.latest(PLACE), null, "the one Kiroshi wrote is no longer of use to anyone");

  // The place Kiroshi writes to can be named too, and then belongs to the owner.
  await user.enter({ value: "ours" });
  await user.enter({ path: "kiroshi/connections/issues", key: "credential" });
  await user.remove();
  assert.deepEqual(bao.latest(PLACE), { credential: "ours" });
});

test("a version is Kiroshi's own only with the ID that Kiroshi wrote, because OpenBao counts from 1 again after its metadata is deleted", async (t) => {
  const { bao, user } = await start(t);
  await user.enter({ value: "ours" });
  bao.deleteMetadata(PLACE);
  bao.write(PLACE, { credential: "theirs" });
  assert.equal(await user.read(), "theirs");
  await assert.rejects(user.enter({ value: "again" }), fails("refused", "secret_changed"));
  await user.remove();
  assert.deepEqual(bao.versions(PLACE), [{ credential: "theirs" }]);
});

test("a secret that somebody patches is theirs, although Kiroshi's ID stays beside it", async (t) => {
  const { bao, user } = await start(t);
  await user.enter({ value: "ours" });
  bao.patch(PLACE, { credential: "theirs" });
  await assert.rejects(user.enter({ value: "again" }), fails("refused", "secret_changed"));
  await user.remove();
  assert.deepEqual(bao.versions(PLACE), [{ credential: "ours" }, { credential: "theirs" }]);
});

test("a secret that somebody writes after Kiroshi's own write was lost is theirs", async (t) => {
  const { bao, user } = await start(t);
  await user.enter({ value: "first" });
  bao.loseWrites = "before";
  await assert.rejects(user.enter({ value: "second" }), fails("unavailable", "secrets_unreachable"));
  bao.loseWrites = null;
  bao.write(PLACE, { credential: "theirs" });
  assert.equal(await user.read(), "theirs");
  await assert.rejects(user.enter({ value: "third" }), fails("refused", "secret_changed"));
  await user.remove();
  assert.deepEqual(bao.versions(PLACE), [{ credential: "first" }, { credential: "theirs" }]);
});

test("when OpenBao's answer is lost, the secret before is used until the change is made again", async (t) => {
  const { bao, user } = await start(t);
  await user.enter({ value: "first" });

  bao.loseWrites = "before";
  await assert.rejects(user.enter({ value: "second" }), fails("unavailable", "secrets_unreachable"));
  assert.equal(await user.read(), "first");

  bao.loseWrites = "after";
  await assert.rejects(user.enter({ value: "third" }), fails("unavailable", "secrets_unreachable"));
  assert.deepEqual(bao.latest(PLACE), { credential: "third" });
  assert.equal(await user.read(), "first", "the address saved beside it is the one before");

  // Whoever changes the address alone keeps the secret, so nothing is deleted at its place.
  user.held = await user.secrets.retire("connections", "issues", user.held);
  assert.equal(await user.read(), "first");

  bao.loseWrites = null;
  await user.enter({ value: "fourth" });
  assert.equal(await user.read(), "fourth");
  assert.equal(user.held.unused, undefined);
});

test("without the version before, an unfinished change is not used", async (t) => {
  const { bao, user } = await start(t);
  await user.enter({ value: "first" });
  bao.deleteMetadata(PLACE);
  bao.loseWrites = "after";
  await assert.rejects(user.enter({ value: "second" }), fails("unavailable", "secrets_unreachable"));
  await assert.rejects(user.read(), fails("refused", "secret_unreadable"));
});

test("a first secret whose answer was lost is Kiroshi's own when it is removed", async (t) => {
  const { bao, user } = await start(t);
  bao.loseWrites = "after";
  await assert.rejects(user.enter({ value: "first" }), fails("unavailable", "secrets_unreachable"));
  assert.equal(user.secrets.describe(user.held), null);
  await user.remove();
  assert.equal(bao.latest(PLACE), null);
});

test("a secret moves with the path to write to, and one that cannot be deleted then is deleted with the new one", async (t) => {
  const { bao, user, open } = await start(t);
  await user.enter({ value: "first" });
  user.secrets = open({ "write-path": "/apps/kiroshi/" });
  assert.equal(await user.read(), "first");

  bao.allows = (method, url) => !url.includes("/delete/");
  await user.enter({ value: "second" });
  assert.equal(await user.read(), "second");
  assert.deepEqual(bao.latest(PLACE), { credential: "first" });
  await assert.rejects(user.remove(), fails("refused", "secret_refused"));

  bao.allows = () => true;
  await user.remove();
  assert.deepEqual([bao.latest(PLACE), bao.latest("kv/apps/kiroshi/connections/issues")], [null, null]);

  user.held = undefined;
  await user.enter({ value: "third" });
  user.secrets = open();
  await user.enter({ value: "fourth" });
  assert.equal(await user.read(), "fourth");
  assert.equal(bao.latest("kv/apps/kiroshi/connections/issues"), null);
});

test("a secret in another OpenBao is not read from this one", async (t) => {
  const { bao, user, logged } = await start(t);
  await user.enter({ value: "first" });
  const elsewhere = await start(t);
  elsewhere.bao.write(PLACE, { credential: "of somebody else" });
  user.secrets = elsewhere.user.secrets;
  await assert.rejects(user.read(), fails("refused", "secret_unreadable"));

  // Without a connection, what an owner enters is kept here. The old one cannot be deleted, and the log says where it is.
  user.secrets = createStoredSecrets({ log: (event, fields) => logged.push({ event, ...fields }) });
  await user.enter({ value: "kept here" });
  assert.deepEqual([user.held.value, user.secrets.describe(user.held), user.secrets.destination("connections", "issues")], ["kept here", { kept: "controller" }, { kept: "controller" }]);
  assert.deepEqual(logged, [{ event: "stored-secret-left", names: ["issues"], server: bao.address, mount: "kv", path: "kiroshi/connections/issues" }]);
  await assert.rejects(user.enter({ path: "team/tracker", key: "token" }), fails("refused", "secret_unreadable"));

  // Once a connection is there, the secret stays until an owner enters it again.
  user.secrets = elsewhere.user.secrets;
  assert.equal(await user.read(), "kept here");
  elsewhere.bao.deleteLatest(PLACE);
  await user.enter({ value: "moved" });
  assert.deepEqual(elsewhere.bao.latest(PLACE), { credential: "moved" });
  assert.equal(JSON.stringify(user.held).includes("kept here"), false);
});

test("one login serves many reads, and one that OpenBao ended is replaced", async (t) => {
  const { bao, user } = await start(t, { auth: { mode: "approle", "role-id": "kiroshi", "secret-id": "made-up" } });
  await user.enter({ value: "first" });
  for (let reads = 0; reads < 5; reads += 1) await user.read();
  assert.equal(bao.loginsMade, 1);
  bao.logins.clear();
  assert.equal(await user.read(), "first");
  assert.equal(bao.loginsMade, 2);
});
