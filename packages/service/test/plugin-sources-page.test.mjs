// Where plugins are listed from, on the **Add a plugin** page: an owner adds a GitHub organization, gives it
// another token and removes it, adds a plugin of it, and reads what is wrong when a source fails.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PLUGIN, world, writePlugin } from "./support/adding.mjs";
import { GITHUB_TOKEN, startGithub } from "./support/github.mjs";
import { startNpm } from "./support/npm.mjs";
import { OPENBAO_TOKEN, startOpenBao } from "./support/openbao.mjs";
import { openWindow } from "./support/pages.mjs";
import { waitFor } from "./support/policy-helpers.mjs";

const NAME = "@acme-robotics/kiroshi-links";
const ADD = "/controller/plugins/add";
const HOUR = 60 * 60 * 1000;

/** An owner's window on **Add a plugin**, with one plugin on GitHub and one of the same name on npm. */
async function start(t, { vault = false } = {}) {
  const here = await world(t);
  const npm = await startNpm(t);
  const github = await startGithub(t);
  let extraOptions = {};
  let bao = null;
  if (vault) {
    bao = await startOpenBao();
    t.after(() => bao.close());
    const folder = mkdtempSync(join(tmpdir(), "kiroshi-bao-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    writeFileSync(join(folder, "token"), OPENBAO_TOKEN, { mode: 0o600 });
    extraOptions = { "vault-address": bao.address, "vault-mount": "kv", "vault-auth-mode": "token", "vault-auth-token-file": join(folder, "token") };
  }
  let ahead = 0;
  const controller = await here.start({ clock: () => Date.now() + ahead, extraOptions });
  const owner = await here.session(controller, "owner-1", "Ana");
  const titled = (title) => ({ configuration: { title, settings: { label: { type: "string" } } } });
  const publish = (version, options = {}) => github.publish(writePlugin(here.scratch, version, { name: NAME, keywords: ["kiroshi-plugin"], manifest: titled("Robot Links"), ...options }));
  publish("1.0.0");
  npm.publish(writePlugin(here.scratch, "7.0.0", { name: NAME, keywords: ["kiroshi-plugin"], manifest: titled("Links on npm") }));
  const window = await openWindow(t, controller, owner);
  await window.go(ADD);
  const dialog = () => document.body.children.at(-1);
  return Object.assign(window, {
    npm,
    github,
    bao,
    scratch: here.scratch,
    publish,
    later: () => (ahead += HOUR),
    dialog,
    /** Presses the button that a dialog ends with. */
    submit: () => [...dialog().all()].find(({ attributes }) => attributes.type === "submit").press(),
    asked: (method) => window.sent.filter((request) => request.path.startsWith("plugin-sources") && request.method === method).map(({ path, body }) => [path, body]),
    async addOrganization(name = "acme-robotics", token = GITHUB_TOKEN) {
      window.press("Add GitHub organization");
      window.byId("source-organization").type(name);
      window.byId("source-token").type(token);
      window.submit();
    },
  });
}

test("an owner adds an organization from its address and one of its plugins, and learns of its next version", async (t) => {
  const window = await start(t);
  await window.says("npm", "Links on npm", "7.0.0");
  window.press("Add GitHub organization");
  await window.says("Kiroshi keeps it in a file that only its own account can read.", "Create one on GitHub");
  window.submit();
  await window.says("Enter the name as it is in the organization's address on GitHub, such as acme-robotics.", "Enter the token.");
  assert.equal(document.activeElement.id, "source-organization");
  window.byId("source-organization").type("acme robotics");
  window.byId("source-token").type("wrong-token");
  window.submit();
  await new Promise(setImmediate);
  assert.deepEqual(window.asked("POST"), [], "nothing is sent before each input holds what it should");

  window.byId("source-organization").type(" https://github.com/Acme-Robotics/kiroshi ");
  window.submit();
  await window.says("GitHub knows no organization “acme-robotics”, or this token cannot read its packages.");
  window.github.isDown = true;
  window.submit();
  await window.says("GitHub is not available right now. Nothing was saved. Try again.");
  window.github.isDown = false;
  window.offline = true;
  window.submit();
  await window.says("Kiroshi does not answer. Nothing was saved.");
  window.offline = false;
  assert.equal(window.byId("source-token").value, "wrong-token", "what was typed stays, to correct it");
  window.byId("source-token").type(`${GITHUB_TOKEN} `);
  const answer = window.hold("plugin-sources");
  window.submit();
  window.submit();
  assert.ok(window.find("button", "Looking for plugins…"));
  answer();
  await window.says("Robot Links", "Links on npm");
  assert.deepEqual([...new Set(window.asked("POST").map(([, body]) => JSON.stringify(body)))].map((body) => JSON.parse(body)), [{ organization: "acme-robotics", token: { value: "wrong-token" } }, { organization: "acme-robotics", token: { value: GITHUB_TOKEN } }]);
  assert.equal(window.asked("POST").length, 3, "the button takes one press at a time");
  assert.equal(document.body.children.length, 0, "the dialog is gone with the token");
  assert.doesNotMatch(window.said.join("\n"), new RegExp(GITHUB_TOKEN, "u"));

  await window.addOrganization();
  await window.says("This organization is in the list already.");
  window.find("button", "Cancel").press();

  // The same name on npm is another package, and each is shown for itself.
  await window.go(`${ADD}/github:acme-robotics/${NAME}`);
  await window.says("Robot Links", "GitHub", "Add it only if you trust acme-robotics.", "Nothing proves where its code comes from");
  assert.ok(window.sent.some(({ path }) => path === `plugin-catalog?query=${encodeURIComponent(NAME)}&source=github%3Aacme-robotics`), "no other source hears the name");
  window.press("Add Robot Links");
  await window.says("Robot Links is added");
  await window.go(`/controller/plugins/${PLUGIN}/versions`);
  await window.says("GitHub", "Kiroshi looks for newer versions while acme-robotics is among the organizations under Add a plugin.");
  await window.go(ADD);
  await window.says("Added", "Links on npm");
  assert.equal(window.find("a", "Links on npm").attributes.href, `${ADD}/npm/${NAME}`, "the one on npm is not the one that was added");
  await window.follow("Links on npm");
  await window.says(`Another package is installed as ${PLUGIN}`, `${NAME} from GitHub has the same ID`);

  window.publish("1.1.0");
  window.later();
  await window.go("/controller");
  await waitFor(async () => (await window.refresh(), window.find("a", "Update")), { label: "the newer version" });
  await window.follow("Update");
  await window.says("1.1.0", "Look at it on GitHub");
  assert.equal(window.find("a", "Look at it on GitHub").attributes.href, "https://github.com/orgs/acme-robotics/packages/npm/package/kiroshi-links");
  window.press("Update to 1.1.0");
  await window.says("Robot Links 1.1.0 is installed");
});

test("the page shows the plugin that the package holds, and says so when the list showed another", async (t) => {
  const window = await start(t);
  await window.addOrganization();
  await window.says("Robot Links");
  // The same version again with another plugin in it, while the Controller still has what it read before.
  window.publish("1.0.0", { pluginId: "acme.tools", manifest: { configuration: { title: "Robot Tools", settings: {} } } });
  await window.go(`${ADD}/github:acme-robotics/${NAME}`);
  await window.says("Look at this once more", "The list showed Robot Links 1.0.0 (example.links) here. The package now holds Robot Tools 1.0.0 (acme.tools), and so does this page. Nothing was added yet.");
  assert.equal(window.byId("page-title").textContent, "Robot Tools");
  assert.equal(window.find("button", "Add Robot Links"), undefined);
  assert.equal(window.sent.some(({ path }) => path === "plugins/add"), false);
  window.press("Add Robot Tools");
  await window.says("Robot Tools is added");
  assert.equal(location.pathname, "/controller/plugins/acme.tools");

  // Another plugin that is installed already has its own page.
  window.publish("1.0.0", { name: "@acme-robotics/more", pluginId: "acme.more" });
  window.later();
  await window.go(ADD);
  await window.says("Robot Links");
  window.publish("1.0.0", { name: "@acme-robotics/more", pluginId: "acme.tools" });
  await window.go(`${ADD}/github:acme-robotics/@acme-robotics/more`);
  await window.says("Another package is installed as acme.tools");
  assert.equal(window.find("button", "Add"), undefined);
});

test("the page says which source fails, takes another token for it, and lists the others", async (t) => {
  const window = await start(t);
  await window.addOrganization();
  await window.says("Robot Links");
  const again = async () => {
    window.later();
    await window.go(ADD);
  };
  window.github.isDown = true;
  await again();
  await window.says("acme-robotics on GitHub is not available right now", "Installed plugins keep working.", "Links on npm");
  await window.go(`${ADD}/github:acme-robotics/${NAME}`);
  await window.says("GitHub is not available right now", "Nothing was added.");
  window.npm.setDown(true);
  await again();
  await window.says("npm and acme-robotics on GitHub are not available right now");
  window.github.isDown = false;
  window.press("Try again");
  await window.says("npm is not available right now", "Robot Links");
  window.npm.setDown(false);

  window.github.tokens = new Set(["second-token"]);
  await again();
  await window.says("GitHub needs another token for acme-robotics", "Links on npm");
  await window.go(`${ADD}/github:acme-robotics/${NAME}`);
  await window.says("GitHub needs another token for acme-robotics", "Nothing was added.");
  await window.go(ADD);
  window.press("Enter another token");
  await window.says("Another token for acme-robotics", "Kept by the Kiroshi Controller.", "It stays in use until the other one works.");
  window.byId("source-token").type("third-token");
  window.submit();
  await window.says("this token cannot read its packages");
  window.byId("source-token").type("second-token");
  window.submit();
  await window.says("Robot Links", "Links on npm");
  assert.doesNotMatch(window.text(), /needs another token/u);
  assert.deepEqual(window.asked("PUT").map(([path]) => path), ["plugin-sources/acme-robotics", "plugin-sources/acme-robotics"]);

  window.byId("remove-acme-robotics").press();
  await window.says("Remove acme-robotics?", "The ones you installed keep working and get no updates.", "Kiroshi deletes its token.");
  window.submit();
  await waitFor(() => !window.text().includes("Robot Links"), { label: "its plugins leave the list" });
  await window.says("Links on npm");
  await window.go(`${ADD}/github:acme-robotics/${NAME}`);
  await window.says("acme-robotics is not in your list", "Add the organization first.");
});

test("an organization without a plugin says what a package needs, and the full name finds one without it", async (t) => {
  const window = await start(t);
  window.publish("1.0.0", { name: "@acme-labs/links", keywords: ["robots"], pluginId: "acme.labs" });
  await window.addOrganization("acme-labs");
  await window.says("acme-labs has no plugin to list", "kiroshi-plugin", "To find one without it, type its full name, such as @acme-labs/links.");
  const search = (words) => {
    window.byId("search").value = words;
    window.byId("search").listeners.get("input")({ currentTarget: window.byId("search") });
  };
  search("@acme-labs/links");
  await window.says("Nothing matches", "If that is the exact name of a package on GitHub, Kiroshi can look at it directly.");

  // A source that is away takes no lookup from the others, and is asked nothing itself.
  window.npm.setDown(true);
  window.later();
  await window.go(ADD);
  search("@Acme-Labs/Links");
  await window.says("npm is not available right now", "If that is the exact name of a package on GitHub, Kiroshi can look at it directly.");
  search("some-package");
  assert.equal(window.find("a", "Look at"), undefined);
  search("@Acme-Labs/Links");
  await window.follow("Look at “@Acme-Labs/Links” on GitHub");
  await window.says("Robot Links", "Where it runs");
  window.npm.setDown(false);

  // An organization can keep a package of its name on npm alone, and the owner says when npm is asked.
  window.npm.publish(writePlugin(window.scratch, "2.0.0", { name: "@acme-labs/public", pluginId: "acme.public", manifest: { configuration: { title: "Public Links", settings: {} } } }));
  await window.go(`${ADD}/github:acme-labs/@acme-labs/public`);
  await window.says("GitHub has no such plugin");
  await window.follow("Look at it on npm");
  await window.says("Public Links", "Where it runs", "Nothing proves where its code comes from");
});

test("with OpenBao the dialog names the place of the token, takes one from there and says why it refuses", async (t) => {
  const window = await start(t, { vault: true });
  window.press("Add GitHub organization");
  window.byId("source-organization").type("acme-robotics");
  await window.says("Kiroshi keeps it in OpenBao at kv/kiroshi/github/acme-robotics.");
  window.bao.allows = (method) => method === "GET";
  window.byId("source-token").type(GITHUB_TOKEN);
  window.submit();
  await window.says("Kiroshi may only read kv/kiroshi/github/acme-robotics in OpenBao.");
  window.byId("source-named").choose();
  window.submit();
  await window.says("Enter the path of the secret.", "Enter the key that has the token.");
  window.byId("source-path").type("team/github");
  window.byId("source-key").type("token");
  window.submit();
  await window.says("Kiroshi can read no secret at kv/team/github");
  window.bao.write("kv/team/github", { token: GITHUB_TOKEN });
  window.submit();
  await window.says("Robot Links");
  window.byId("token-acme-robotics").press();
  await window.says("Kept in OpenBao at kv/team/github with the key token.", "Kiroshi keeps it in OpenBao at kv/kiroshi/github/acme-robotics.");
  window.find("button", "Cancel").press();
  window.byId("remove-acme-robotics").press();
  await window.says("One that you saved there yourself stays.");
  window.submit();
  await waitFor(() => !window.text().includes("Robot Links"), { label: "it leaves the list" });
  assert.deepEqual(window.bao.latest("kv/team/github"), { token: GITHUB_TOKEN });
});
