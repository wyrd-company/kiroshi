// A package from a folder or another registry goes through the pages of a listed one: the page that adds
// a plugin, and the page that updates it. Only the question where the package is belongs to it alone.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";

import { packDirectoryToTarball, sha512Integrity } from "../src/plugins/tarball.mjs";
import { PLUGIN, SERVERS, world, writePlugin } from "./support/adding.mjs";
import { startNpm } from "./support/npm.mjs";
import { openWindow } from "./support/pages.mjs";
import { waitFor } from "./support/policy-helpers.mjs";

const TITLES = { configuration: { title: "Link Titles", settings: { label: { type: "string" } } } };

async function setup(t) {
  const here = await world(t);
  await startNpm(t);
  const controller = await here.start();
  const owner = await here.session(controller, "owner-1", "Ana");
  await here.agent(controller, owner, "a");
  const window = await openWindow(t, controller, owner);
  const folder = (version, { manifest, ...options } = {}) => writePlugin(here.scratch, version, { description: "Shows what a link leads to.", ...options, manifest: { ...TITLES, ...manifest } });
  /** Says in the dialog where the package is, from the list or from a plugin's Versions. */
  const choose = async (directory) => {
    window.byId("package-folder").value = directory;
    window.press("Review package");
  };
  const fromList = async (directory) => {
    await window.go("/controller/plugins/add");
    window.press("Add from a folder or registry");
    await choose(directory);
  };
  const fromVersions = async (directory) => {
    await window.go(`/controller/plugins/${PLUGIN}/versions`);
    window.press("Install from a folder or registry");
    await choose(directory);
  };
  const paths = () => window.sent.filter(({ method }) => method === "POST").map(({ path }) => path);
  return { here, controller, owner, window, folder, fromList, fromVersions, paths };
}

async function addFrom(s, directory) {
  await s.fromList(directory);
  await s.window.says("Where it runs");
  s.window.press("Add Link Titles");
  await s.window.says("Link Titles is added");
}

test("a plugin from a folder is added on the page of the list, and works when it is done", async (t) => {
  const s = await setup(t);
  const { window, controller } = s;
  await controller.api("pairings", { method: "POST", session: s.owner, body: { link: s.here.servers.link(SERVERS.a), environmentId: "env-a" } });
  await s.fromList(s.folder("1.0.0"));
  await window.says("Link Titles", "Shows what a link leads to.", "What it uses", "Who uses it", "Where it runs", "Kiroshi Controller and server-a, and servers you add later", "A folder on the server", "Its code runs with Kiroshi's own rights. Add it only if you trust example.");
  assert.equal(location.pathname, "/controller/plugins/add/package");
  assert.doesNotMatch(window.text(), /Nothing proves|npm|undefined/u);
  window.byId("use-on").choose();
  window.press("Add Link Titles");
  await window.says("Change where it runs");
  await waitFor(async () => (await window.refresh(), window.text().split("Running").length === 3), { label: "it runs in both places" });
  await window.says("Link Titles is added", "It is on for everyone who is signed in to T3 Code");
  assert.deepEqual(s.paths(), ["plugins/stage", "plugins/add"]);
  assert.equal(controller.events.filter(({ event }) => event === "plugin-failed").length, 0);
});

test("a folder that holds the installed version says so, and one with a newer version leads to the update", async (t) => {
  const s = await setup(t);
  const { window, folder } = s;
  await addFrom(s, folder("1.0.0"));
  await s.fromList(folder("1.0.0"));
  await window.says("Link Titles is already added", "Version 1.0.0 is installed. To install a change, give it a higher version.");
  assert.equal(window.byId("add"), null);
  await s.fromVersions(folder("1.0.0"));
  await window.says("1.0.0 is not newer", "Version 1.0.0 is installed. To install a change, give it a higher version.");

  const newer = folder("1.1.0");
  writeFileSync(join(newer, "CHANGELOG.md"), "# Changelog\n\n## 1.1.0\n\nTitles show at once.\n");
  await s.fromList(newer);
  await window.says("Version 1.0.0 is installed, and this package holds 1.1.0.");
  window.press("Update to 1.1.0");
  await window.says("Update Link Titles to 1.1.0", "You have 1.0.0.", "Titles show at once.", "What it uses");
  window.press("Update to 1.1.0");
  await window.says("Link Titles 1.1.0 is installed");

  await s.fromVersions(folder("1.2.0"));
  await window.says("Update Link Titles to 1.2.0", "Its author wrote no notes for this version.");
  assert.doesNotMatch(window.text(), /Look at it on|undefined/u);
  window.press("Update to 1.2.0");
  await window.says("Link Titles 1.2.0 is installed");
  assert.ok(!s.paths().includes("plugins/trust"));
});

test("a package that is another plugin, or comes from somewhere else, changes nothing", async (t) => {
  const s = await setup(t);
  const { window, folder } = s;
  await addFrom(s, folder("1.0.0"));
  await s.fromVersions(folder("2.0.0", { pluginId: "acme.tools" }));
  await window.says("This package holds another plugin", "It is Link Titles (acme.tools). Nothing was changed.");
  await s.fromVersions(folder("2.0.0", { name: "@acme/kiroshi-links" }));
  await window.says("This package comes from somewhere else", "The installed plugin is @example/kiroshi-links from a folder on the server, and takes versions only from there.");
  await s.fromList(folder("2.0.0", { name: "@acme/kiroshi-links" }));
  await window.says(`Another package is installed as ${PLUGIN}`, "@example/kiroshi-links from a folder on the server has the same ID");
});

test("a broken package says what is wrong with it, and one whose code does not start points at the log", async (t) => {
  const s = await setup(t);
  const { window, folder, controller, here } = s;
  await s.fromList(join(here.scratch, "missing"));
  await window.says("This plugin cannot be added", "There is no folder ", " on the Controller.", "Nothing was added.", "Try again");
  const directory = folder("1.0.0", { manifest: { places: ["nowhere"] } });
  await s.fromList(directory);
  await window.says("This plugin cannot be added", "places", "Nothing was added.");
  // Its author puts it right and tries again on the same page.
  const repaired = folder("1.0.0", { load: "missingName();" });
  await s.fromList(repaired);
  await window.says("Where it runs");
  window.press("Add Link Titles");
  await window.says("This plugin cannot be added", "Its code does not start. The Controller's log says why. Nothing was added.");
  const failed = controller.events.filter(({ event }) => event === "plugin-failed");
  assert.equal(failed.length, 1);
  assert.match(failed[0].pluginSays[0], /missingName is not defined/u);
  assert.doesNotMatch(window.text(), /missingName/u);

  await addFrom(s, folder("1.0.0"));
  await s.fromVersions(folder("1.1.0", { load: "missingName();" }));
  await window.says("Update Link Titles to 1.1.0");
  window.press("Update to 1.1.0");
  await window.says("This version cannot be installed", "Its code does not start. The Controller's log says why. 1.0.0 keeps working. Nothing was changed.");
  await s.fromVersions(join(here.scratch, "missing"));
  await window.says("This version cannot be installed", "There is no folder ", " on the Controller.", "1.0.0 keeps working.");
});

test("a package from another registry takes the same page, and a registry that is down says so", async (t) => {
  const s = await setup(t);
  const { window } = s;
  const bytes = packDirectoryToTarball(s.folder("1.0.0", { name: "links" }));
  const server = createServer((request, response) => {
    if (request.url.endsWith(".tgz")) return void response.end(bytes);
    if (request.url !== "/links/1.0.0") return void response.writeHead(404).end();
    response.end(JSON.stringify({ name: "links", version: "1.0.0", dist: { tarball: `${registry}/links.tgz`, integrity: sha512Integrity(bytes) } }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const registry = `http://127.0.0.1:${server.address().port}`;
  const open = (registryUrl) => window.go("/controller/plugins/add/package", { from: { kind: "public-registry", packageName: "links", version: "1.0.0", registryUrl } });
  await open(registry);
  await window.says("Where it runs", "127.0.0.1", "Add it only if you trust its author.");
  window.press("Add Link Titles");
  await window.says("Link Titles is added");
  await open("http://127.0.0.1:9");
  await window.says("This plugin cannot be added", "The registry at 127.0.0.1:9 does not answer.", "Try again");

  // The address alone names no package.
  await window.go("/controller/plugins/add/package");
  await window.says("Nothing is published yet", "Add from a folder or registry");
});
