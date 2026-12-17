import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { buildId, listing, selectBuild } from "../src/builds.mjs";
import { loadIdentity } from "../src/identity.mjs";
import { makeBuild } from "./support/builds.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "kiroshi-service-"));

test("the signing key is created once, kept private and reused", () => {
  const state = scratch();
  try {
    const first = loadIdentity(state);
    const second = loadIdentity(state);
    assert.equal(second.publicKey, first.publicKey);
    assert.equal(second.fingerprint, first.fingerprint);
    assert.equal(statSync(first.file).mode & 0o777, 0o600);
    assert.notEqual(loadIdentity(scratch()).publicKey, first.publicKey, "another state has another identity");
    assert.throws(() => loadIdentity(scratch(), { create: false }), /No signing key/u);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test("a key readable by others is refused", () => {
  const state = scratch();
  try {
    const { file } = loadIdentity(state);
    chmodSync(file, 0o640);
    assert.throws(() => loadIdentity(state), /readable by other accounts/u);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});

test("installing, restarting, promoting and rolling back keep the active and known-good builds", () => {
  const state = scratch();
  const work = scratch();
  try {
    const one = makeBuild(join(work, "one"), "one");
    const two = makeBuild(join(work, "two"), "two");
    const oneId = buildId(listing(one));
    const twoId = buildId(listing(two));

    assert.throws(() => selectBuild(state, {}), /No build has been installed/u);
    assert.throws(() => selectBuild(state, { rollback: true }), /no known-good build/u);

    const first = selectBuild(state, { build: one });
    first.activate();
    assert.equal(first.id, oneId);
    assert.equal(first.knownGood, null);
    assert.equal(first.files, 3);
    assert.deepEqual(first.change, { kind: "activate", from: null, to: oneId });
    assert.equal(readFileSync(join(first.folder, "assets", "entry.js"), "utf8"), readFileSync(join(one, "assets", "entry.js"), "utf8"));

    const restart = selectBuild(state, {});
    assert.equal(restart.id, oneId);
    assert.equal(restart.change, null);
    assert.equal(selectBuild(state, { build: one }).change, null, "the same build again changes nothing");

    const promoted = selectBuild(state, { build: two });
    promoted.activate();
    assert.equal(promoted.id, twoId);
    assert.equal(promoted.knownGood, oneId);
    assert.deepEqual(promoted.change, { kind: "activate", from: oneId, to: twoId });

    // The served copy belongs to the state; changing the source folder changes nothing served.
    writeFileSync(join(two, "assets", "entry.js"), "changed\n");
    assert.equal(selectBuild(state, {}).id, twoId);

    const rolledBack = selectBuild(state, { rollback: true });
    rolledBack.activate();
    assert.equal(rolledBack.id, oneId);
    assert.equal(rolledBack.knownGood, twoId);
    assert.deepEqual(rolledBack.change, { kind: "rollback", from: twoId, to: oneId });
    const current = JSON.parse(readFileSync(join(state, "builds", "current.json"), "utf8"));
    assert.equal(current.active, oneId);
    assert.equal(current.knownGood, twoId);

    // A third build drops the oldest.
    const three = makeBuild(join(work, "three"), "three");
    const third = selectBuild(state, { build: three });
    third.activate();
    assert.equal(third.knownGood, oneId);
    assert.deepEqual(readdirSync(join(state, "builds")).sort(), [buildId(listing(three)), "current.json", oneId].sort());
    assert.throws(() => selectBuild(state, { build: one, rollback: true }), /either --build or --rollback/u);
  } finally {
    rmSync(state, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("a start that never activates leaves the active and known-good builds and their folders as they were", () => {
  const state = scratch();
  const work = scratch();
  try {
    const one = makeBuild(join(work, "one"), "one");
    const two = makeBuild(join(work, "two"), "two");
    const three = makeBuild(join(work, "three"), "three");
    selectBuild(state, { build: one }).activate();
    selectBuild(state, { build: two }).activate();
    const before = readFileSync(join(state, "builds", "current.json"), "utf8");
    // A promotion that stops before it listens, and a rollback that does.
    const staged = selectBuild(state, { build: three });
    assert.equal(staged.id, buildId(listing(three)));
    selectBuild(state, { rollback: true });
    assert.equal(readFileSync(join(state, "builds", "current.json"), "utf8"), before, "nothing recorded without activation");
    assert.ok(readdirSync(join(state, "builds")).includes(buildId(listing(one))), "the rollback target stays");
    assert.equal(selectBuild(state, {}).id, buildId(listing(two)), "a plain restart serves the build that was active");
    const rollback = selectBuild(state, { rollback: true });
    assert.equal(rollback.id, buildId(listing(one)), "rollback still reaches the previous build");
    rollback.activate();
    assert.deepEqual(readdirSync(join(state, "builds")).sort(), [buildId(listing(one)), buildId(listing(two)), "current.json"].sort(), "the staged candidate is dropped at the next activation");
    // A start that activates after another one changed the state refuses to overwrite it.
    const stale = selectBuild(state, { build: three });
    selectBuild(state, { rollback: true }).activate();
    assert.throws(() => stale.activate(), /changed while this start was waiting/u);
  } finally {
    rmSync(state, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("a retained build changed on disk stops the start", () => {
  const state = scratch();
  const work = scratch();
  try {
    const selected = selectBuild(state, { build: makeBuild(join(work, "one"), "one") });
    selected.activate();
    writeFileSync(join(selected.folder, "assets", "entry.js"), "globalThis.marker = 'tampered';\n");
    assert.throws(() => selectBuild(state, {}), /has changed on disk/u);
  } finally {
    rmSync(state, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("a build without index.html, with a reserved path or a symbolic link is refused", () => {
  const state = scratch();
  const work = scratch();
  try {
    mkdirSync(join(work, "empty"));
    assert.throws(() => selectBuild(state, { build: join(work, "empty") }), /no index.html/u);
    const reserved = makeBuild(join(work, "reserved"), "r");
    mkdirSync(join(reserved, "plugins"));
    assert.throws(() => selectBuild(state, { build: reserved }), /reserves/u);
    const linked = makeBuild(join(work, "linked"), "l");
    symlinkSync("/etc/passwd", join(linked, "assets", "passwd"));
    assert.throws(() => selectBuild(state, { build: linked }), /symbolic link/u);
    assert.equal(existsSync(join(state, "builds", "current.json")), false);
  } finally {
    rmSync(state, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});
