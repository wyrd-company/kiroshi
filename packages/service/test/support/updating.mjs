// Shared by the tests that update a plugin: a Controller that added one from npm, with a clock that a test
// moves, because the Controller asks npm again only after a while.
import assert from "node:assert/strict";

import { add, requestFor, stage, world, writePlugin } from "./adding.mjs";
import { startNpm } from "./npm.mjs";

export const NAME = "@example/kiroshi-links";
export const HOUR = 60 * 60 * 1000;

/** A Controller whose clock a test moves, with `example.links` 1.0.0 added from npm. `prepare` runs before that. */
export async function withPlugin(t, options = {}, prepare = async () => {}) {
  const here = await world(t);
  const npm = await startNpm(t);
  let ahead = 0;
  const clock = () => Date.now() + ahead;
  const controller = await here.start({ clock });
  const owner = await here.session(controller, "owner-1", "Ana");
  await prepare(here, controller, owner);
  npm.publish(writePlugin(here.scratch, "1.0.0", options));
  const added = await add(controller, owner, requestFor(await stage(controller, owner, { source: "npm", packageName: NAME, version: "1.0.0" }), "add-1"));
  assert.equal(added.status, 201, JSON.stringify(added.body));
  return { here, npm, controller, clock, owner, later: (ms) => (ahead += ms) };
}
