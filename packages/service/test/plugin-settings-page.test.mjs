// The Controller's page where an owner sets a plugin's values for everyone, walked by its own script in a
// small fake DOM against a running Controller: what it asks for, what it sends, what it says is wrong, and
// what becomes of two owners who save at once.
import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { emptyBaseRevision, publishBaseRevision } from "@wyrd-company/kiroshi-service-contract";

import { hintOf, linesOf, problemWith, UNREADABLE } from "../src/extensions/ui/setting-controls.js";
import { world, writePlugin } from "./support/adding.mjs";
import { OPENBAO_TOKEN, startOpenBao } from "./support/openbao.mjs";
import { openWindow } from "./support/pages.mjs";
import { CONTRACT_HEADERS, installLocalPlugin, waitFor } from "./support/policy-helpers.mjs";

const PLUGIN = "example.links";
const SETTINGS = `/controller/plugins/${PLUGIN}/settings`;
const configuration = {
  title: "Link Titles",
  settings: {
    place: { type: "string", title: "Where it shows", enum: ["header", "sidebar"] },
    preview: { type: "boolean", title: "Show a preview" },
    greeting: { type: "string", title: "Greeting" },
    contact: { type: "string", title: "Who to ask", format: "email" },
    limit: { type: "integer", title: "Titles in a message", minimum: 1, maximum: 9 },
    most: { type: "integer", title: "Titles in a thread" },
    labels: { type: "array", title: "Labels", items: { type: "string" }, maxItems: 2 },
    days: { type: "array", title: "Days", items: { type: "string", enum: ["Monday", "Friday"] } },
    owners: { type: "object", title: "Owners", entries: { key: { title: "Folder" }, value: { title: "Email", format: "email" } } },
    queues: { type: "array", title: "Queues", items: { type: "object", properties: { name: { type: "string", title: "Name" }, hours: { type: "integer", title: "Hours", minimum: 1 }, loud: { type: "boolean", title: "Loud" } } } },
    names: { type: "object", title: "Names", entries: { key: { title: "Key" }, value: { title: "Text" } } },
    flags: { type: "array", title: "Flags", items: { type: "boolean" } },
    rules: { type: "object", title: "Rules" },
    handle: { type: "string", title: "Your handle", own: true },
  },
  constraints: [
    { kind: "lte", setting: "limit", limitSetting: "most" },
    { kind: "forbid_when", setting: "greeting", forbiddenValue: "none", whenSetting: "place", equals: "header", message: "A header needs a greeting." },
  ],
  ownerSettings: { project: { type: "string", title: "Project key", pattern: "[A-Z]{2,5}", patternHint: "Two to five capital letters." } },
};
const connections = [{ name: "tracker", title: "Issue tracker", actions: ["read"], credential: true }];

/** A Controller with an owner and the plugin. `options` are more of the Controller's own. */
async function start(t, { manifest = { configuration, connections }, options, backendContract = "1.4" } = {}) {
  const here = await world(t);
  const controller = await here.start({ owners: ["owner-1", "owner-2"], extraOptions: options });
  const owner = await here.session(controller, "owner-1", "Ana");
  await installLocalPlugin(controller, owner, writePlugin(here.scratch, "1.0.0", { manifest, backend: { backendContract } }));
  return { here, controller, owner, base: async () => (await controller.api("configuration", { session: owner })).body.base.latest };
}

async function openSettings(t, controller, session) {
  const window = await openWindow(t, controller, session);
  await window.go(SETTINGS);
  await window.says("For everyone");
  const at = (id) => window.byId(id) ?? assert.fail(`There is no ${id}. The page says: ${window.text()}`);
  const buttonIn = (id, label) => {
    let around = at(id);
    while (!String(around.attributes.class).split(" ").includes("setting")) around = around.parent;
    return [...around.all()].find((element) => element.tagName === "button" && (element.getAttribute("aria-label") ?? element.textContent).startsWith(label));
  };
  return Object.assign(window, {
    at,
    buttonIn,
    shown: () => window.byId("page-title").parent.parent.parent.visibleText,
    /** The inputs of an editor's rows, by what their IDs end with. */
    inputs: (id, end) => [...at(`${id}`).parent.all()].filter(({ tagName, id: own }) => tagName === "input" && own.startsWith(`${id}-`) && own.endsWith(end)),
    problem: (id) => window.byId(`${id}-problem`).textContent,
    async save(...says) {
      at("save-settings").press();
      await window.says(...says);
    },
    published: () => window.sent.filter(({ path }) => path === "configuration/base").map(({ body }) => body),
  });
}

test("a locked choice uses the same words as its menu and saves the declared key", async (t) => {
  const mode = { type: "string", title: "When to bind", enum: ["on-thread-open", "Manually"] };
  const { controller, owner, base } = await start(t, { manifest: { configuration: { ...configuration, settings: { mode } } } });
  const window = await openSettings(t, controller, owner);
  window.at("team-mode").pick("On thread open");
  window.at("team-mode-lock").pick("No, same for all");
  await window.save("Saved.");
  assert.equal((await base()).layer.plugins[PLUGIN].settings.mode, "on-thread-open");
  assert.deepEqual((await base()).locked[PLUGIN], ["mode"]);
  await window.refresh();
  window.at("source-team-mode").press();
  await window.says("Team setting · On thread open");
  assert.deepEqual(linesOf(mode, "Manually"), ["Manually"]);
  assert.deepEqual(linesOf({ type: "string" }, "on-thread-open"), ["on-thread-open"]);
});

test("the origin of a grouped choice shows its field title and menu label", async (t) => {
  const mode = { type: "string", title: "When to bind", enum: ["on-thread-open", "manual"] };
  const groups = { type: "array", title: "Groups", items: { type: "object", properties: { mode } } };
  const { controller, owner, base } = await start(t, { manifest: { configuration: { ...configuration, settings: { groups } } } });
  const window = await openSettings(t, controller, owner);
  window.at("team-groups").press();
  window.at("team-groups-1-mode").pick("On thread open");
  await window.save("Saved.");
  assert.deepEqual((await base()).layer.plugins[PLUGIN].settings.groups, [{ mode: "on-thread-open" }]);
  await window.refresh();
  window.at("source-team-groups").press();
  await window.says("Team setting · When to bind: On thread open");
  assert.doesNotMatch(document.body.textContent, /on-thread-open/u);
});

test("an owner sets every kind of setting in the form, and only what changed is sent", async (t) => {
  const { controller, owner, base } = await start(t);
  const window = await openSettings(t, controller, owner);
  await window.says("Only for owners", "People never see these.", "Each person's own", "Your handle. Each person fills these in for themselves");
  assert.equal(window.at("save-settings").disabled, true);
  assert.equal(window.byId("team-handle"), null, "nobody sets what belongs to each person");

  window.at("owner-project").type("KIR");
  window.at("team-place").pick("sidebar");
  window.at("team-preview").choose(false);
  window.at("team-greeting").type("Hello");
  window.at("team-contact").type("  ana@example.com ");
  window.at("team-limit").type("3");
  window.at("team-limit-lock").pick("No, same for all");
  for (const label of ["new", "old"]) {
    window.at("team-labels").type(label);
    window.buttonIn("team-labels", "Add").press();
  }
  window.at("team-days").pick("Friday");
  window.buttonIn("team-days", "Add").press();
  window.at("team-owners").press();
  window.inputs("team-owners", "-key")[0].type("docs/");
  window.inputs("team-owners", "-value")[0].type("ben@example.com");
  window.at("team-queues").press();
  window.inputs("team-queues", "-name")[0].type("Security");
  window.inputs("team-queues", "-hours")[0].type("4");
  for (const label of ["On", "Off"]) {
    window.at("team-flags").pick(label);
    window.buttonIn("team-flags", "Add").press();
  }
  window.at("team-rules").type('{ "deep": [1] }');
  await window.save("Saved. It applies to everyone now.");
  assert.equal(window.at("save-settings").disabled, true);

  const settings = { place: "sidebar", preview: false, greeting: "Hello", contact: "ana@example.com", limit: 3, labels: ["new", "old"], days: ["Friday"], owners: { "docs/": "ben@example.com" }, queues: [{ name: "Security", hours: 4 }], flags: [true, false], rules: { deep: [1] } };
  const { revision, layer, locked, owner: owned, summary } = await base();
  assert.deepEqual([layer.plugins[PLUGIN].settings, locked, owned, summary], [settings, { [PLUGIN]: ["limit"] }, { [PLUGIN]: { project: "KIR" } }, `Changed the settings of ${PLUGIN}`]);

  // The same entry once more would change nothing, and is still not dropped without a word.
  window.at("team-owners").press();
  window.inputs("team-owners", "-key")[1].type("docs/");
  window.inputs("team-owners", "-value")[1].type("ben@example.com");
  assert.equal(window.at("save-settings").disabled, false);
  window.at("save-settings").press();
  assert.equal(window.problem(window.inputs("team-owners", "-key")[1].id), "Use a different name. This one is already in the list.");
  window.at("discard-settings").press();

  // Emptied and cleared values are nobody's, a list can be empty for everyone, and the rest stays.
  window.at("team-contact").type("");
  window.at("team-place").pick("Not set");
  window.buttonIn("team-preview", "Clear").press();
  window.buttonIn("team-owners", "Clear").press();
  window.buttonIn("team-days", "Remove Friday").press();
  await window.save("Saved. It applies to everyone now.");
  const { place, preview, contact, owners, ...left } = settings;
  const after = await base();
  assert.deepEqual([after.revision, after.layer.plugins[PLUGIN].settings], [revision + 1, { ...left, days: [] }]);
  assert.deepEqual(Object.keys(window.published()[1]).sort(), ["expectedRevision", "layer", "locked", "summary"], "the owner settings did not change");
  assert.match(window.shown(), /Not set.*Empty/u);

  // A switch in an item can be set and taken back, with the rest of the item as it was.
  const loud = window.at("team-queues-1-loud");
  const queues = async () => (await base()).layer.plugins[PLUGIN].settings.queues;
  loud.choose();
  await window.save("Saved. It applies to everyone now.");
  assert.deepEqual(await queues(), [{ name: "Security", hours: 4, loud: true }]);
  const clearLoud = () => [...loud.parent.parent.all()].find(({ tagName }) => tagName === "button").press();
  clearLoud();
  assert.deepEqual([loud.checked, document.activeElement], [false, loud]);
  await window.save("Saved. It applies to everyone now.");
  assert.deepEqual(await queues(), [{ name: "Security", hours: 4 }]);

  // An item that was saved with the switch alone says nothing without it, and goes only when the owner removes it.
  for (const member of ["name", "hours"]) window.at(`team-queues-1-${member}`).type("");
  loud.choose();
  await window.save("Saved. It applies to everyone now.");
  assert.deepEqual(await queues(), [{ loud: true }]);
  clearLoud();
  window.at("save-settings").press();
  assert.equal(window.problem("team-queues-1-name"), "An item that says nothing is not saved. Fill it in, or remove it.");
  assert.deepEqual(await queues(), [{ loud: true }]);
  window.buttonIn("team-queues", "Remove item").press();
  await window.save("Saved. It applies to everyone now.");
  assert.deepEqual(await queues(), []);

  window.at("team-greeting").type("Bye");
  await window.says("Not saved yet");
  window.at("discard-settings").press();
  assert.equal(window.at("team-greeting").value, "Hello");
  assert.doesNotMatch(window.shown(), /Not saved yet/u);
});

test("the form says beside each input what is wrong, and sends nothing until it is right", async (t) => {
  const { controller, owner, base } = await start(t);
  const window = await openSettings(t, controller, owner);
  const { revision } = await base();
  const refused = async (id, says, at = id) => {
    window.at("save-settings").press();
    assert.equal(window.problem(at), says);
    assert.equal(document.activeElement, window.at(id));
  };

  window.at("team-contact").type("ana");
  assert.equal(window.problem("team-contact"), "Enter an email address, such as name@example.com.", "said once the input is left");
  await refused("team-contact", "Enter an email address, such as name@example.com.");
  window.at("team-contact").type("");
  assert.equal(window.problem("team-contact"), "", "an empty one is right again");
  window.at("team-limit").type("many");
  await refused("team-limit", "Enter a whole number.");
  window.at("team-limit").type("12");
  await refused("team-limit", "Enter 9 or less.");
  window.at("team-limit").type("");
  window.at("owner-project").type("kiroshi");
  await refused("owner-project", "Two to five capital letters.");
  window.at("owner-project").type("");
  window.at("team-rules").type("{");
  await refused("team-rules", 'Enter a JSON object, such as { "name": "value" }.');
  window.at("team-rules").type("");

  // What is typed and not added, a half entry, one name twice and an empty item are not dropped without a word.
  window.at("team-labels").type("waiting");
  await refused("team-labels", "Choose Add, or leave this empty.");
  window.at("team-labels").type("");
  window.at("team-owners").press();
  await refused(window.inputs("team-owners", "-key")[0].id, "Enter a value for “Folder”.");
  window.inputs("team-owners", "-key")[0].type("docs/");
  await refused(window.inputs("team-owners", "-value")[0].id, "Enter an email address, such as name@example.com.");
  window.inputs("team-owners", "-value")[0].type("ben@example.com");
  window.at("team-owners").press();
  window.inputs("team-owners", "-key")[1].type("docs/");
  await refused(window.inputs("team-owners", "-key")[0].id, "Use a different name. This one is already in the list.");
  window.at("discard-settings").press();
  window.at("team-queues").press();
  await refused(window.inputs("team-queues", "-name")[0].id, "An item that says nothing is not saved. Fill it in, or remove it.");
  window.inputs("team-queues", "-hours")[0].type("0");
  await refused(window.inputs("team-queues", "-hours")[0].id, "Enter 1 or more.");
  window.at("discard-settings").press();
  for (const label of ["a", "b", "c"]) {
    window.at("team-labels").type(label);
    window.buttonIn("team-labels", "Add").press();
  }
  await refused("team-labels", "Remove items until there are at most 2.", "team-labels-list");
  window.at("discard-settings").press();

  // A value that is the same for all has to be there.
  window.at("team-place-lock").pick("No, same for all");
  assert.equal(window.problem("team-place-lock"), "Set a value too. Without one, nobody has any.");
  await refused("team-place-lock", "Set a value too. Without one, nobody has any.");
  window.at("team-place").pick("header");
  assert.equal(window.problem("team-place-lock"), "");
  assert.deepEqual(window.published(), []);

  // What only the Controller checks comes back to each place that it names, in words of this page.
  window.at("team-limit").type("5");
  window.at("team-most").type("4");
  window.at("team-greeting").type("none");
  await window.save("Correct what is marked above, then save again.");
  assert.deepEqual([window.problem("team-greeting"), window.problem("team-limit")], ["A header needs a greeting.", "Enter no more than “Titles in a thread”."]);
  assert.equal(document.activeElement, window.at("team-greeting"), "the first one has the focus");
  assert.equal((await base()).revision, revision);
  window.at("team-greeting").listeners.get("blur")({});
  assert.equal(window.problem("team-greeting"), "A header needs a greeting.", "it stays when the owner goes on to the next one");
  window.at("team-most").type("5");
  window.at("team-greeting").type("Hello");
  await window.save("Saved. It applies to everyone now.");
  assert.equal(window.problem("team-limit"), "", "it was right once the other setting changed");
  assert.deepEqual((await base()).locked, { [PLUGIN]: ["place"] });
});

test("the second of two owners who save at once keeps their edits, sees the newer values and saves again", async (t) => {
  const { here, controller, owner, base } = await start(t);
  const other = await here.session(controller, "owner-2", "Ben");
  const first = await openSettings(t, controller, owner);
  const set = async (settings, more = {}) => {
    const { revision, layer } = await base();
    const answer = await controller.api("configuration/base", { method: "POST", session: other, body: { expectedRevision: revision, layer: { ...layer, plugins: { [PLUGIN]: { enabled: true, settings } } }, ...more } });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
  };

  first.at("team-greeting").type("From Ana");
  first.at("team-labels").type("mine");
  first.buttonIn("team-labels", "Add").press();
  await set({ greeting: "From Ben", labels: ["his", "too"], limit: 4 }, { locked: { [PLUGIN]: ["limit"] } });
  await first.save("Another owner saved first", "Your changes are still here and not saved yet.");
  await first.says("Another owner changed this to “From Ben” meanwhile.", "Another owner changed this meanwhile to:histoo");
  assert.deepEqual([first.at("team-greeting").value, first.at("team-limit").value, first.at("team-limit-lock").value], ["From Ana", "4", "no"]);
  first.buttonIn("team-labels", "Use it").press();
  await first.save("Saved. It applies to everyone now.");
  const merged = await base();
  assert.deepEqual([merged.layer.plugins[PLUGIN], merged.locked, merged.publishedBy.name], [{ enabled: true, settings: { greeting: "From Ana", labels: ["his", "too"], limit: 4 } }, { [PLUGIN]: ["limit"] }, "Ana"]);
  assert.doesNotMatch(first.shown(), /meanwhile|Another owner/u);

  // An open page hears of a change by itself. What the owner changed stays there too, also while they look at another view.
  first.at("team-greeting").type("Ana again");
  await first.follow("Overview");
  await set({ greeting: "Ben again", limit: 5 });
  await first.go(SETTINGS);
  await first.says("Another owner changed this to “Ben again” meanwhile.");
  assert.deepEqual([first.at("team-greeting").value, first.at("team-limit").value], ["Ana again", "5"]);
  await first.save("Saved. It applies to everyone now.");
  assert.equal((await base()).layer.plugins[PLUGIN].settings.greeting, "Ana again");

  // An answer that got lost is no other owner.
  first.at("team-greeting").type("Sent twice");
  await set({ greeting: "Sent twice", limit: 5 });
  await first.save("Saved. It applies to everyone now.");
  first.at("team-greeting").type("Offline");
  first.offline = true;
  await first.save("Kiroshi does not answer", "Your changes are still here. Save again.");
});

test("what an owner is changing stays when the plugin asks for something else meanwhile, and is saved or refused as it is then", async (t) => {
  const { here, controller, owner, base } = await start(t);
  const other = await here.session(controller, "owner-2", "Ben");
  const describe = async (settings, values) => {
    const { revision, layer } = await base();
    const changed = values && { ...layer, plugins: { ...layer.plugins, [PLUGIN]: { enabled: true, settings: values } } };
    const answer = await controller.api("configuration/base", { method: "POST", session: other, body: { expectedRevision: revision, layer: changed ?? layer, schemas: { [PLUGIN]: { settings } } } });
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
  };
  await describe({ extra: { type: "string", title: "Extra" } });
  const window = await openSettings(t, controller, owner);
  window.at("team-greeting").type("From Ana");
  window.at("team-labels").type("half typed");
  await describe({ extra: { type: "string", title: "Extra" }, greeting: { type: "string", description: "Shown first." }, labels: { type: "array", description: "On each message." } });
  await window.save("Choose Add, or leave this empty.");
  window.at("team-labels").type("");
  await window.save("Another owner saved first", "Your changes are still here and not saved yet.");
  assert.equal(window.at("team-greeting").value, "From Ana");
  assert.doesNotMatch(window.shown(), /Saved\. It applies|has changed meanwhile/u);
  await window.save("Saved. It applies to everyone now.", "Shown first.", "On each message.");
  assert.equal((await base()).layer.plugins[PLUGIN].settings.greeting, "From Ana");

  // A value that does not suit it any more is refused by what holds now, and not by what the form knew.
  window.at("team-limit").type("8");
  window.at("team-extra").type("Mine");
  await describe({ limit: { type: "integer", maximum: 3 } });
  await window.refresh();
  await window.says("What this setting takes has changed meanwhile. Your change is still here.", "You cannot set this any more, so your change cannot be saved.");
  assert.deepEqual([window.at("team-limit").value, window.at("team-extra").value], ["8", "Mine"]);
  const sent = window.published().length;
  window.at("save-settings").press();
  assert.deepEqual([window.problem("team-extra"), document.activeElement, window.published().length], ["Drop this change to save the others.", window.at("team-extra"), sent]);
  window.buttonIn("team-extra", "Drop my change").press();
  assert.equal(window.byId("team-extra"), null);
  await window.save("Correct what is marked above, then save again.");
  assert.equal(window.problem("team-limit"), "This value must be at most 3.");
  window.at("team-limit").type("2");
  await window.save("Saved. It applies to everyone now.", "1 to 3.");
  assert.doesNotMatch(window.shown(), /meanwhile/u);
  const { layer } = await base();
  assert.deepEqual(layer.plugins[PLUGIN].settings, { greeting: "From Ana", limit: 2 });

  // Nor does the form go on refusing by a limit that is lifted since.
  window.at("team-limit").type("7");
  assert.equal(window.problem("team-limit"), "Enter 3 or less.");
  await describe({});
  await window.refresh();
  await window.save("Saved. It applies to everyone now.", "1 to 9.");
  assert.equal((await base()).layer.plugins[PLUGIN].settings.limit, 7);

  // The setting becomes another kind, with a value of it, in the moment before the owner saves theirs.
  const texts = { type: "array", title: "Extra", items: { type: "string" } };
  await describe({ extra: texts });
  await window.refresh();
  const typeItem = (text) => (window.at("team-extra").type(text), window.buttonIn("team-extra", "Add").press());
  typeItem("mine");
  await describe({ extra: { type: "string", title: "Extra" } }, { extra: "theirs" });
  await window.save("Another owner saved first", "Another owner changed this to “theirs” meanwhile.", "What this setting takes has changed meanwhile. Your change is still here.");
  assert.match(window.shown(), /mine/u);
  await window.save("Correct what is marked above, then save again.");
  assert.equal(window.problem("team-extra-list"), "This value must be of type string.");
  assert.match(window.shown(), /mine/u);
  assert.equal((await base()).layer.plugins[PLUGIN].settings.extra, "theirs");
  window.buttonIn("team-extra", "Use it").press();
  assert.deepEqual([window.at("team-extra").value, document.activeElement, window.at("save-settings").disabled], ["theirs", window.at("team-extra"), true]);
});

test("a save sends back what nobody touched exactly as it was: entries, locks and what is required", async (t) => {
  const { controller, owner, base } = await start(t);
  const { revision, layer } = await base();
  const settings = { names: { "docs/ ": " two spaces ", lines: "one\ntwo" }, owners: { "old-org": "old@x.y", "my-org": "my@x.y", contoso: "contoso@x.y" }, queues: [{}] };
  const decided = { required: { [PLUGIN]: { settings: [], first: true } }, locked: { [PLUGIN]: ["project", "labels"] }, owner: { [PLUGIN]: { project: "KIR" } } };
  const seeded = await controller.api("configuration/base", { method: "POST", session: owner, body: { expectedRevision: revision, layer: { ...layer, plugins: { [PLUGIN]: { enabled: true, settings } } }, ...decided } });
  assert.equal(seeded.status, 201, JSON.stringify(seeded.body));
  const window = await openSettings(t, controller, owner);
  window.at("owner-project").type("ABC");
  window.at("team-names").press();
  window.inputs("team-names", "-key")[2].type(" new ");
  window.inputs("team-names", "-value")[2].type("entry");
  window.at("team-queues").press();
  window.inputs("team-queues", "-name")[1].type("Security");
  await window.save("Saved. It applies to everyone now.");
  const after = await base();
  assert.deepEqual(after.layer.plugins[PLUGIN].settings, { ...settings, names: { ...settings.names, new: "entry" }, queues: [{}, { name: "Security" }] });
  assert.deepEqual([after.locked, after.required, after.owner], [decided.locked, decided.required, { [PLUGIN]: { project: "ABC" } }]);

  // Each row stays itself when another one goes, with what is typed in it.
  const [first, second] = window.inputs("team-owners", "-key");
  second.type("old-org");
  assert.equal(window.problem(second.id), "Use a different name. This one is already in the list.");
  window.at("team-owners").press();
  window.inputs("team-owners", "-key")[3].type("half");
  [...first.parent.parent.parent.all()].find(({ tagName }) => tagName === "button").press();
  assert.deepEqual([window.inputs("team-owners", "-key"), window.inputs("team-owners", "-value")].map((inputs) => inputs.map(({ value }) => value)), [["old-org", "contoso", "half"], ["my@x.y", "contoso@x.y", ""]]);
  window.inputs("team-owners", "-value")[2].type("half@x.y");
  await window.save("Saved. It applies to everyone now.");
  assert.deepEqual((await base()).layer.plugins[PLUGIN].settings.owners, { "old-org": "my@x.y", contoso: "contoso@x.y", half: "half@x.y" });
});

test("the owner sees who is identified and which calls are allowed before entering an address", async (t) => {
  const limited = { ...connections[0], name: "votes", title: "Votes", signed: true, personOnly: true, controllerOnly: true };
  const { controller, owner } = await start(t, { manifest: { configuration, connections: [...connections, limited] }, backendContract: "1.5" });
  const window = await openSettings(t, controller, owner);
  const votes = window.at("connection-votes-title").parent;
  assert.match(votes.textContent, /Kiroshi signs each call.*name and sign-in ID.*started by a person.*stay on the Controller.*Address/u);
  assert.doesNotMatch(window.at("connection-tracker-title").parent.textContent, /signs each call|started by a person|stay on the Controller/u);
});

test("an owner enters where a plugin's service is and its credential, and the page never shows it again", async (t) => {
  const bao = await startOpenBao();
  t.after(() => bao.close());
  const folder = mkdtempSync(join(tmpdir(), "kiroshi-settings-page-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, "token"), OPENBAO_TOKEN, { mode: 0o600 });
  const { here, controller, owner } = await start(t, { options: { "vault-address": bao.address, "vault-mount": "kv", "vault-auth-mode": "token", "vault-auth-token-file": join(folder, "token") } });
  const window = await openSettings(t, controller, owner);
  const at = (part) => window.at(`connection-tracker-${part}`);
  const save = async (...says) => (window.press("Save connection"), window.says(...says));
  const sent = () => window.sent.filter(({ method, path }) => method === "PUT" && path.endsWith("/connections/tracker")).map(({ body }) => body);
  const PLACE = `kv/kiroshi/connections/${PLUGIN}.tracker`;
  await window.says("Connections", "Issue tracker", `Kiroshi keeps it in OpenBao at ${PLACE}.`);

  at("address").type("issues.example.com");
  await save("Enter the address of the service", "Enter the credential.");
  assert.equal(document.activeElement, at("address"));
  at("address").type("http://169.254.169.254/");
  at("credential").type("planted-credential-5e21 ");
  await save("Kiroshi never connects to this kind of address");
  at("address").listeners.get("blur")({});
  assert.match(window.problem("connection-tracker-address"), /never connects/u);
  at("address").type("https://issues.example.com/rpc");
  bao.allows = (method) => method === "GET";
  await save("Nothing was saved", `Kiroshi may only read ${PLACE} in OpenBao.`);
  assert.equal(at("credential").value, "planted-credential-5e21 ", "the owner can try again");
  // Another page forgets it, and keeps the address that was typed.
  await window.follow("Overview");
  await window.go(SETTINGS);
  assert.deepEqual([at("credential").value, at("address").value], ["", "https://issues.example.com/rpc"]);
  await save("Enter the credential.");
  at("credential").type("planted-credential-5e21 ");
  bao.allows = () => true;
  await save("Saved. Link Titles can call it now.", `Kept in OpenBao at ${PLACE} with the key credential.`);
  assert.deepEqual(bao.latest(PLACE), { credential: "planted-credential-5e21" });

  // Another address leaves the credential alone, and nothing on the page holds it.
  at("address").type("https://issues.example.com/v2");
  await save("Saved. Link Titles can call it now.");
  assert.deepEqual(sent().at(-1), { url: "https://issues.example.com/v2" });
  const held = [...document.body.all(), ...window.at("page-title").parent.parent.parent.all()].flatMap(({ value, attributes, textContent }) => [value, ...Object.values(attributes), textContent]).join(" ");
  assert.doesNotMatch(held, /planted-credential/u);

  // Replaced by one that an owner keeps in OpenBao.
  bao.write("kv/team/tracker", { token: "theirs" });
  at("replace").press();
  at("named").choose();
  await save("Enter the path of the secret.", "Enter the key that has the credential.");
  at("path").type("team/gone");
  at("key").type("token");
  await save("Kiroshi can read no secret at kv/team/gone with the key token.");
  at("path").type("team/tracker");
  await save("Kept in OpenBao at kv/team/tracker with the key token.");
  assert.deepEqual(sent().at(-1).credential, { path: "team/tracker", key: "token" });

  at("remove").press();
  await window.says("Remove the connection to Issue tracker?", "One that you saved there yourself stays.");
  window.press("Remove connection");
  await window.says("Removed.", "Enter it here");
  assert.equal(at("address").value, "");
  assert.deepEqual(bao.latest("kv/team/tracker"), { token: "theirs" });

  // The name belongs to a connection for every plugin.
  const shared = await controller.api("connections", { method: "POST", session: owner, headers: CONTRACT_HEADERS, body: { name: `${PLUGIN}.tracker`, url: "https://shared.example.com/", allowedActions: ["read"] } });
  assert.equal(shared.status, 201);
  at("address").type("https://issues.example.com/rpc");
  at("credential").type("another");
  await save("belongs to a connection that every plugin can call");

  const others = await openWindow(t, controller, await here.session(controller, "member-1", "Chloe"));
  await others.go(SETTINGS);
  await others.says("Service owners manage the plugins here");
  assert.deepEqual(others.sent.filter(({ path }) => path !== "plugins"), []);
});

test("a plugin without settings says so, and one with only a person's own has nothing to save", async (t) => {
  const { controller, owner } = await start(t, { manifest: { configuration: { title: "Quick Prompts", settings: {} } } });
  const window = await openWindow(t, controller, owner);
  await window.go(SETTINGS);
  await window.says("Quick Prompts has no settings.");
  assert.equal(window.byId("save-settings").parent.parent.hidden, true);
});

test("the form accepts exactly what the Controller accepts", () => {
  const manifest = {
    "a.b": {
      settings: {
        email: { type: "string", format: "email" },
        uri: { type: "string", format: "uri" },
        text: { type: "string", minLength: 2, maxLength: 4 },
        code: { type: "string", pattern: "a|b+", patternHint: "One a, or some b." },
        whole: { type: "integer", minimum: -1, maximum: 3 },
        share: { type: "number", maximum: 0.5 },
        some: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 2 },
      },
    },
  };
  const values = { email: ["a@b", "a@b@c", "a b@c", "@b"], uri: ["https://x", "x:y", "https:", "1x:y", "x: y"], text: ["a", "ab", "abcd", "abcde"], code: ["a", "bbb", "ab", ""], whole: [-2, -1, 3, 4], share: [0.5, 0.51, -8], some: [[], ["a"], ["a", "b", "c"]] };
  for (const [setting, tried] of Object.entries(values)) {
    const schema = manifest["a.b"].settings[setting];
    for (const value of tried) {
      const request = { expectedRevision: 0, layer: { id: "base", name: "Team base", plugins: { "a.b": { enabled: true, settings: { [setting]: value } } } } };
      const { outcome } = publishBaseRevision({ current: emptyBaseRevision(), request, publisher: {}, now: "2026-01-01T00:00:00.000Z", manifestSchemas: manifest, installed: ["a.b"] });
      assert.equal(problemWith(schema, value) === null, outcome === "published", `${setting}: ${JSON.stringify(value)}`);
    }
  }
  assert.equal(problemWith({ type: "number" }, UNREADABLE), "Enter a number.");
  assert.equal(hintOf({ description: "How many.", minimum: 1, maximum: 5 }), "How many. 1 to 5.");
  assert.equal(hintOf({ minLength: 1 }), "At least 1 character.");
  assert.deepEqual(linesOf({ type: "array", items: { type: "object", properties: { name: { type: "string", title: "Name" }, loud: { type: "boolean" } } } }, [{ name: "Security", loud: true }]), ["Name: Security, loud: On"]);
  const other = { array: "text", object: ["a"], string: { a: 1 } };
  for (const schema of [{ type: "array", items: { type: "string" } }, { type: "array", items: { type: "object", properties: { name: { type: "string" } } } }, { type: "object", entries: { key: { title: "K" }, value: { title: "V" } } }, { type: "string" }, { type: "boolean" }]) {
    assert.equal(linesOf(schema, other[schema.type] ?? null).length, 1, "a value of another kind is one line");
  }
  assert.deepEqual(linesOf({ type: "array", items: { type: "object", properties: { name: { type: "string" } } } }, ["a", 2]), ['["a",2]']);
});

/** An owner imports a JSON file through the Plugins menu, including the Controller's validation and save. */
async function teamFile(t) {
  const setup = await start(t);
  const { controller, owner, base } = setup;
  const { layer, revision } = await base();
  layer.plugins[PLUGIN] = { enabled: true, settings: { greeting: "Hello" } };
  const decisions = {
    required: { [PLUGIN]: { settings: [], first: true } },
    locked: { [PLUGIN]: ["greeting"] },
    owner: { [PLUGIN]: { project: "KIR" } },
  };
  const saved = await controller.api("configuration/base", { method: "POST", session: owner, body: { layer, expectedRevision: revision, ...decisions } });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const window = await openWindow(t, controller, owner);
  function review(file) {
    window.press("Import team settings");
    window.byId("team-file").files = [new File([JSON.stringify(file)], "settings.json")];
    window.press("Review changes");
  }
  return { ...setup, window, review, decisions, original: await base() };
}

test("a 0.6.1 list of required settings makes no change and publishes no revision", async (t) => {
  const { window, review, original, base } = await teamFile(t);
  const required = { [PLUGIN]: { settings: ["greeting"], first: false } };
  review({ ...original, required });
  await window.says("Everyone already has these settings.");
  assert.equal(window.find("button", "Change for everyone"), undefined);
  assert.equal(window.sent.some(({ path }) => path === "configuration/base"), false);
  assert.deepEqual(await base(), original);
});

test("importing a file without the newer lists keeps requirements, locks and owner values", async (t) => {
  const { window, review, original, decisions, base } = await teamFile(t);
  const { layer, schemas } = original;
  layer.plugins[PLUGIN].settings.greeting = "Welcome";
  review({ layer, schemas });
  await window.says("Change for everyone", "Hello", "Welcome");
  assert.doesNotMatch(document.body.textContent, /Required|Same for everyone|Only for owners/u);
  window.press("Change for everyone");
  await waitFor(() => !window.find("button", "Change for everyone"), { label: "the import completes" });
  const { required, locked, owner, layer: applied } = await base();
  assert.deepEqual({ required, locked, owner }, decisions);
  assert.equal(applied.plugins[PLUGIN].settings.greeting, "Welcome");
});

test("each decision about an unknown plugin is refused before an owner can publish the file", async (t) => {
  const { window, review, original, decisions, base } = await teamFile(t);
  for (const [key, values] of Object.entries(decisions)) {
    review({ ...original, [key]: { "example.unknown": values[PLUGIN] } });
    await window.says('Plugin "example.unknown" is not installed.');
    assert.equal(window.find("button", "Change for everyone"), undefined);
    window.press("Cancel");
  }
  assert.deepEqual(await base(), original);
});

test("a team import cannot replace what another owner saved after the comparison", async (t) => {
  const { window, review, original, here, controller, base } = await teamFile(t);
  const session = await here.session(controller, "owner-2", "Bea");
  const { layer, revision } = original;
  review({ ...original, layer: { ...layer, name: "Imported name" } });
  await window.says("Change for everyone", "Imported name");
  const saved = await controller.api("configuration/base", { method: "POST", session, body: { layer: { ...layer, name: "Bea’s name" }, expectedRevision: revision } });
  assert.equal(saved.status, 201);
  window.press("Change for everyone");
  await window.says("Someone saved other settings.");
  assert.deepEqual(await base(), saved.body.published);
});

test("a member exports only the visible team settings", async (t) => {
  const { here, controller, original } = await teamFile(t);
  const member = await here.session(controller, "member-1", "Dev");
  const window = await openWindow(t, controller, member);
  assert.equal(window.find("button", "Import team settings"), undefined);
  let download;
  const create = document.createElement;
  t.mock.method(document, "createElement", (name) => {
    const element = create(name);
    if (name === "a") element.click = () => { download = resolveObjectURL(element.getAttribute("href")); };
    return element;
  });
  window.press("Export team settings");
  const { layer, schemas, required, locked } = original;
  assert.deepEqual(JSON.parse(await download.text()), { layer, schemas, required, locked });
});
