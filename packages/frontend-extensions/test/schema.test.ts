// Checks the JSON Schema that defines the contract's values: that it is a valid JSON Schema
// 2020-12 document, that the fixtures and every value the package produces conform to it, and
// that the registry and the schema agree on which declarations are valid.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { Ajv2020 } from "ajv/dist/2020.js";

import {
  createRegistry,
  createScope,
  checkIntegration,
  hostThreadField,
  hostView,
  SUPPORTED_CONTRACT_VERSIONS,
  VIEW_POINTS,
  VIEW_POINTS_THROUGH_13,
} from "../src/index.ts";
import type { ContributionState, FieldValue, MessageCheckContext, ThreadRef } from "../src/index.ts";
import hoverAndLinks from "../fixtures/hover-and-links.ts";
import places from "../fixtures/places.ts";
import companion from "../fixtures/synthetic-companion.ts";
import specExample from "../fixtures/spec-example.ts";
import synthetic from "../fixtures/synthetic-plugin.ts";
import { GENERATED_FILE, SCHEMA_FILE, generate } from "../tools/generate-contract.ts";
import { fakeContainer } from "./support/fake-dom.ts";

const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8")) as { $id: string };
const ajv = new Ajv2020({ strict: true, allErrors: true });

function validator(definition: string) {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${definition}`);
  assert.ok(validate, `the schema defines ${definition}`);
  return (value: unknown): boolean => validate(value) as boolean;
}

/** A plugin definition without its functions: what the schema's root describes. */
function declarationOf(definition: unknown): unknown {
  if (typeof definition !== "object" || definition === null) return definition;
  const { contributions, ...rest } = definition as Record<string, unknown>;
  const withoutFunctions = (value: unknown): unknown =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([, member]) => typeof member !== "function"))
      : value;
  return { ...rest, contributions: Array.isArray(contributions) ? contributions.map(withoutFunctions) : contributions };
}

describe("contract schema", () => {
  it("is a valid JSON Schema 2020-12 document that compiles in strict mode", () => {
    assert.equal(ajv.validateSchema(schema), true, ajv.errorsText());
    ajv.addSchema(schema);
    assert.ok(ajv.getSchema(schema.$id));
  });

  it("agrees with the registry on 1.4 places and their version boundaries", () => {
    const accepts = validator("PluginDeclaration");
    const plugin = declarationOf(places) as Record<string, unknown>;
    assert.equal(accepts(plugin), true);
    for (const contribution of places.contributions) {
      const withOne = (version: string, value: unknown) => {
        const definition = { ...places, contractVersion: version, contributions: [value] };
        const declaration = declarationOf(definition);
        const registry = createRegistry([{ source: "places", definition }]);
        assert.equal(registry.diagnostics.length === 0, accepts(declaration), contribution.point);
        return declaration;
      };
      assert.equal(accepts(withOne("1.4", contribution)), true, contribution.point);
      assert.equal(accepts(withOne("1.3", contribution)), false, contribution.point);
      if (contribution.point === "composer-below") assert.equal(accepts(withOne("1.4", { ...contribution, side: "middle" })), false);
      if (contribution.point === "right-panel-tab") assert.equal(accepts(withOne("1.4", { ...contribution, letter: "KK" })), false);
    }
    assert.equal(accepts({ ...plugin, contributions: [{ point: "sidebar-widget", id: "old", title: "Old" }] }), false);
    const thread = { environmentId: "local", threadId: "one" };
    for (const role of ["user", "assistant"]) assert.ok(validator("MessageActionScope")({ thread, message: { messageId: "m", role, text: "Hello" } }));
    assert.ok(validator("GroupMenuScope")({ groupId: "g", threads: [thread] }));
  });

  it("agrees with the registry on 1.5 places, and refuses them in every earlier version", () => {
    const accepts = validator("PluginDeclaration");
    for (const contribution of hoverAndLinks.contributions) {
      for (const contractVersion of SUPPORTED_CONTRACT_VERSIONS) {
        const definition = { ...hoverAndLinks, contractVersion, contributions: [contribution] };
        const registry = createRegistry([{ source: "places", definition }]);
        const expected = contractVersion === "1.5";
        assert.equal(accepts(declarationOf(definition)), expected, `${contribution.point} in ${contractVersion}`);
        assert.equal(registry.find(contribution.point, hoverAndLinks.pluginId, contribution.id) !== undefined, expected, `${contribution.point} in ${contractVersion}`);
        if (!expected) assert.deepEqual(registry.diagnostics.map(({ code }) => code), ["unknown-extension-point"]);
      }
    }
    for (const contribution of places.contributions) {
      const definition = { ...places, contractVersion: "1.5", contributions: [contribution] };
      assert.equal(accepts(declarationOf(definition)), true, contribution.point);
      assert.equal(createRegistry([{ source: "places", definition }]).plugins.length, 1, contribution.point);
    }
  });

  it("gives a link menu a web link or a file inside the workspace, in or outside a conversation", () => {
    const accepts = validator("LinkMenuScope");
    const conversation = { thread: { environmentId: "local", threadId: "one" }, project: { environmentId: "local", projectId: "p" }, isServerThread: true };
    const outside = { thread: null, project: null, isServerThread: false };
    const web = { kind: "web", url: "https://example.com/a", text: "A" };
    const file = (path: string, more: object = {}) => ({ kind: "file", path, text: path, ...more });
    for (const link of [web, { ...web, url: "http://localhost:3000", text: "" }, file("README.md"), file(".github/workflows/check.yml"), file("src/..a/b...ts", { line: 3, column: 1 })]) {
      assert.ok(accepts({ link, ...conversation }), JSON.stringify(link));
      assert.ok(accepts({ link, ...outside }), JSON.stringify(link));
    }
    for (const path of ["", "/etc/passwd", "../other", "src/../../other", "src/..", "./src", "src//a", "src/", "C:/src", "C:\\src", "src\\a", "~/notes"]) {
      assert.equal(accepts({ link: file(path), ...conversation }), false, path);
    }
    for (const link of [{ ...web, url: "javascript:alert(1)" }, { ...web, url: "file:///etc/passwd" }, { ...web, kind: "file" }, { ...file("a.ts"), kind: "web" }, file("a.ts", { line: 0 }), { ...web, path: "a.ts" }]) {
      assert.equal(accepts({ link, ...conversation }), false, JSON.stringify(link));
    }
    for (const mixed of [{ ...outside, project: conversation.project }, { ...outside, isServerThread: true }]) assert.equal(accepts({ link: web, ...mixed }), false, JSON.stringify(mixed));
    const menu = createRegistry([{ source: "places", definition: hoverAndLinks }]).contributions("link-menu")[0]!;
    const host = { openThread() {}, openPage() {}, reportError() {} };
    const { signal } = new AbortController();
    assert.equal(menu.items({ scope: { link: web as never, ...conversation }, host, signal }).length, 1);
    assert.deepEqual(menu.items({ scope: { link: web as never, ...outside }, host, signal }), []);
  });

  it("registers new places alongside existing views without invoking callbacks", () => {
    const details = { point: "thread-details-widget", id: "details", title: "Details", mount() { assert.fail("mounted during registration"); } };
    const definition = { ...places, contributions: [...places.contributions, details] };
    const registry = createRegistry([{ source: "places", definition }]);
    assert.deepEqual(registry.diagnostics, []);
    for (const { point, id } of places.contributions) assert.ok(registry.find(point, places.pluginId, id));
    assert.equal(registry.contributions("thread-details-widget")[0]?.mount, details.mount);
    assert.equal(registry.contributions("right-panel-tab")[0]?.letter, "K");
    assert.deepEqual(registry.contributions("composer-below").map(({ side }) => side), ["left", "right"]);
    assert.equal(typeof registry.contributions("group-menu")[0]?.items, "function");
    assert.equal(registry.contributions("thread-header")[0]?.startsHidden, true);
    const menu = places.contributions.find((item) => item.point === "thread-menu");
    for (const invalid of [{ ...menu, items: null }, { ...menu, icon: "bad" }, { ...details, startsHidden: "yes" }, { ...details, point: "sidebar-widget" }]) {
      const rejected = createRegistry([{ source: "invalid", definition: { ...places, contributions: [invalid] } }]);
      assert.equal(rejected.plugins.length, 0);
    }
    assert.equal(checkIntegration({ point: "sidebar-widget", contractVersion: "1.4" }).ok, false);
  });

  it("builds context-dependent actions and checked submenus only when opened", () => {
    const registry = createRegistry([{ source: "places", definition: places }]);
    const host = { openThread() {}, openPage() {}, reportError() {} };
    const signal = new AbortController().signal;
    const thread = { environmentId: "dev", threadId: "one" };
    const scope = { thread, project: null, isServerThread: false };
    const menu = registry.contributions("thread-menu")[0]!;
    assert.deepEqual(menu.items({ scope, signal, host }), []);
    const [action] = menu.items({ scope: { ...scope, isServerThread: true }, signal, host });
    assert.equal(typeof action?.run, "function");
    const group = registry.contributions("group-menu")[0]!;
    const [submenu] = group.items({ scope: { groupId: "group", threads: [thread] }, signal, host });
    assert.ok(submenu?.items);
    assert.equal(submenu.items.length, 2);
    for (const { run, ...label } of submenu.items) {
      assert.equal(typeof run, "function");
      assert.ok(validator("MenuItemLabel")(label));
    }
    assert.equal(validator("MenuItemLabel")({ title: "Bad", checked: "yes" }), false);
    const details = { point: "thread-details-widget", id: "a", title: "A", startsHidden: true, mount() {} };
    for (const contractVersion of ["1.3", "1.4"]) {
      const definition = { ...places, contractVersion, contributions: [details] };
      assert.equal(validator("PluginDeclaration")(declarationOf(definition)), contractVersion === "1.4");
      assert.equal(createRegistry([{ source: "details", definition }]).plugins.length, contractVersion === "1.4" ? 1 : 0);
    }
  });

  it("preserves opaque T3 Code IDs and rejects controls or oversized values", () => {
    const id = " new/🧵?group=a,b#one%2F%ZZ ";
    const thread = { environmentId: id, threadId: id };
    const project = { environmentId: id, projectId: id };
    const message = { messageId: id, thread, project, isServerThread: true, providerInstanceId: id, model: "model", delivery: "queue" };
    const scope = { thread, project, isServerThread: true, limitReached: false, message };
    assert.deepEqual(createScope("message-check", scope).message, message);
    assert.ok(validator("CheckedMessage")(message));
    assert.ok(validator("GroupMenuScope")({ groupId: id, threads: [thread] }));
    for (const invalid of ["", "bad\n", "x\u0085", "🧵".repeat(4097)]) {
      assert.equal(validator("GroupMenuScope")({ groupId: invalid, threads: [] }), false);
      assert.equal(validator("CheckedMessage")({ ...message, providerInstanceId: invalid }), false);
      assert.throws(() => createScope("message-check", { ...scope, message: { ...message, messageId: invalid } }), TypeError);
    }
  });

  it("can keep a sign-in context across message checks", () => {
    const session = new AbortController();
    const check = new AbortController();
    const context: MessageCheckContext = { signInSignal: session.signal, signal: check.signal };
    assert.equal(context.signInSignal, session.signal);
    assert.notEqual(context.signInSignal, new AbortController().signal);
    check.abort();
    assert.equal(context.signInSignal?.aborted, false);
    session.abort();
    assert.equal(context.signInSignal?.aborted, true);
  });

  it("generates the committed data types, enumerations and limits", () => {
    assert.equal(readFileSync(GENERATED_FILE, "utf8"), generate(schema), "run pnpm generate");
  });

  it("accepts the declarations of every fixture", () => {
    const root = validator("PluginDeclaration");
    for (const fixture of [synthetic, companion, specExample]) {
      assert.equal(root(declarationOf(fixture)), true, `${fixture.pluginId}: ${ajv.errorsText()}`);
    }
  });
});

describe("registry and schema agreement", () => {
  const mount = () => {};
  const observe = () => {};
  const widget = { point: "sidebar-widget", id: "widget", title: "Widget", mount };
  const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1z"/></svg>';
  const button = { ...widget, point: "composer-button", icon };
  const field = { point: "thread-field", id: "field", title: "Field", valueType: "text", capabilities: ["display"], observe };
  const choice = { ...field, valueType: "choice", choices: [{ value: "a", label: "A" }] };
  const page = { ...widget, point: "sidebar-page" };
  const messageCheck = { ...widget, point: "message-check", id: "check", progress: "Checking", check: () => ({ action: "send" }) };
  const shown = { icon, singular: "field", plural: "fields" };
  const plugin = (contributions: unknown[], extra: Record<string, unknown> = {}) => ({ pluginId: "agree.probe", contractVersion: "1.0", contributions, ...extra });
  const cases: readonly (readonly [string, unknown])[] = [
    ["a widget", plugin([widget])],
    ["every view point under 1.2", plugin(VIEW_POINTS_THROUGH_13.filter((point) => point !== "message-check").map((point, index) => ({ ...widget, id: `view-${index}`, point, ...(point === "composer-button" ? { icon } : {}) })), { contractVersion: "1.2" })],
    ["every view point under 1.3", plugin(VIEW_POINTS_THROUGH_13.map((point, index) => (point === "message-check" ? messageCheck : { ...widget, id: `view-${index}`, point, ...(point === "composer-button" || point === "sidebar-page" ? { icon } : {}) })), { contractVersion: "1.3" })],
    ...["1.0", "1.1", "1.2"].map((contractVersion) => [`a message check under ${contractVersion}`, plugin([messageCheck], { contractVersion })] as const),
    ["a message check with a tone", plugin([{ ...messageCheck, tone: "warning" }], { contractVersion: "1.3" })],
    ["a message check with another tone", plugin([{ ...messageCheck, tone: "error" }], { contractVersion: "1.3" })],
    ["a message check that does not say what it does", plugin([{ ...messageCheck, progress: undefined }], { contractVersion: "1.3" })],
    ["a message check with a blank progress", plugin([{ ...messageCheck, progress: " " }], { contractVersion: "1.3" })],
    ["a message check with an icon", plugin([{ ...messageCheck, icon }], { contractVersion: "1.3" })],
    ["a tone on a sidebar widget", plugin([{ ...widget, tone: "warning" }], { contractVersion: "1.3" })],
    ["a page with an icon under 1.2", plugin([{ ...page, icon }], { contractVersion: "1.2" })],
    ["a page without an icon under 1.3", plugin([page], { contractVersion: "1.3" })],
    ["names on a page", plugin([{ ...page, ...shown }], { contractVersion: "1.3" })],
    ...["text", "number", "boolean"].map((valueType) => [`a ${valueType} field that says how it is shown`, plugin([{ ...field, valueType, ...shown }], { contractVersion: "1.3" })] as const),
    ["a choice field that says how it is shown", plugin([{ ...choice, ...shown }], { contractVersion: "1.3" })],
    ["a field that says how it is shown under 1.2", plugin([{ ...field, ...shown }], { contractVersion: "1.2" })],
    ["a field with only a singular under 1.0", plugin([{ ...field, singular: "field" }])],
    ...["icon", "singular", "plural"].map((member) => [`a field without its ${member} under 1.3`, plugin([{ ...field, ...shown, [member]: undefined }], { contractVersion: "1.3" })] as const),
    ["a field with a blank plural", plugin([{ ...field, ...shown, plural: " " }], { contractVersion: "1.3" })],
    ["a composer button without an icon", plugin([{ ...widget, point: "composer-button" }], { contractVersion: "1.2" })],
    ["a composer button with text for an icon", plugin([{ ...button, icon: "+" }], { contractVersion: "1.2" })],
    ["a composer button whose icon has no xmlns", plugin([{ ...button, icon: "<svg viewBox=\"0 0 1 1\"></svg>" }], { contractVersion: "1.2" })],
    ["an icon at the limit", plugin([{ ...button, icon: icon.padEnd(8192) }], { contractVersion: "1.2" })],
    ["an icon over the limit", plugin([{ ...button, icon: icon.padEnd(8193) }], { contractVersion: "1.2" })],
    ["an icon with a byte order mark, an XML declaration, comments and a doctype", plugin([{ ...button, icon: `\ufeff<?xml version="1.0" encoding="UTF-8"?>\n<!-- Made by <svg> tool -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n${icon.replace("xmlns=", "xmlns = ")}\n<!-- end -->\n` }], { contractVersion: "1.2" })],
    ["an icon on a sidebar widget", plugin([{ ...widget, icon }], { contractVersion: "1.2" })],
    ["a composer button under 1.1", plugin([button], { contractVersion: "1.1" })],
    ["a composer button under 1.0", plugin([button])],
    ["a settings section with manages", plugin([{ ...widget, point: "settings-section", manages: ["defaultIdentity", "servers"] }], { contractVersion: "1.1" })],
    ["a settings section with empty manages", plugin([{ ...widget, point: "settings-section", manages: [] }], { contractVersion: "1.1" })],
    ["a settings section with invalid manages key", plugin([{ ...widget, point: "settings-section", manages: ["bad key"] }], { contractVersion: "1.1" })],
    ["a settings section with a digit-leading manages key", plugin([{ ...widget, point: "settings-section", manages: ["1stOption"] }], { contractVersion: "1.1" })],
    ["a settings section with duplicate manages keys", plugin([{ ...widget, point: "settings-section", manages: ["a", "a"] }], { contractVersion: "1.1" })],
    ["manages on a sidebar widget", plugin([{ ...widget, manages: ["a"] }], { contractVersion: "1.1" })],
    ["a settings section under 1.0", plugin([{ ...widget, point: "settings-section" }])],
    ["another point under 1.1", plugin([widget], { contractVersion: "1.1" })],
    ["every field value type", plugin(["text", "number", "boolean"].map((valueType, index) => ({ ...field, id: `f-${index}`, valueType })).concat([{ ...choice, id: "c" }]))],
    ["no contributions", plugin([])],
    ["order at the limits", plugin([{ ...widget, id: "low", order: -1000 }, { ...widget, id: "high", order: 1000 }])],
    ["a 60 character title", plugin([{ ...widget, title: "x".repeat(60) }])],
    ["a 60 code point title with an emoji", plugin([{ ...widget, title: `${"A".repeat(58)} 🛠` }])],
    ["a 61 code point title with an emoji", plugin([{ ...widget, title: `${"A".repeat(59)} 🛠` }])],
    ["a 200 code point choice value with an emoji", plugin([{ ...choice, choices: [{ value: `${"a".repeat(199)}🛠`, label: "A" }] }])],
    ["a 201 code point choice value with an emoji", plugin([{ ...choice, choices: [{ value: `${"a".repeat(200)}🛠`, label: "A" }] }])],
    ["a 64 character plugin ID", plugin([], { pluginId: "a".repeat(64) })],
    ["64 contributions", plugin(Array.from({ length: 64 }, (_, index) => ({ ...widget, id: `w-${index}` })))],
    ["50 choices", plugin([{ ...choice, choices: Array.from({ length: 50 }, (_, index) => ({ value: `v${index}`, label: `V${index}` })) }])],
    ["65 contributions", plugin(Array.from({ length: 65 }, (_, index) => ({ ...widget, id: `w-${index}` })))],
    ["a 65 character plugin ID", plugin([], { pluginId: "a".repeat(65) })],
    ["an uppercase plugin ID", plugin([], { pluginId: "Acme" })],
    ["a plugin ID with two dots", plugin([], { pluginId: "a..b" })],
    ["a malformed version", plugin([], { contractVersion: "1" })],
    ["a version with a leading zero", plugin([], { contractVersion: "01.0" })],
    ["a numeric version", plugin([], { contractVersion: 1 })],
    ["missing contributions", { pluginId: "agree.probe", contractVersion: "1.0" }],
    ["an unknown point", plugin([{ ...widget, point: "toolbar" }])],
    ["an uppercase contribution ID", plugin([{ ...widget, id: "Widget" }])],
    ["a 49 character contribution ID", plugin([{ ...widget, id: `a${"b".repeat(48)}` }])],
    ["a blank title", plugin([{ ...widget, title: "   " }])],
    ["an empty title", plugin([{ ...widget, title: "" }])],
    ["a 61 character title", plugin([{ ...widget, title: "x".repeat(61) }])],
    ["a title with a control character", plugin([{ ...widget, title: "a\tb" }])],
    ["a fractional order", plugin([{ ...widget, order: 1.5 }])],
    ["an order past the limit", plugin([{ ...widget, order: 1001 }])],
    ["a string order", plugin([{ ...widget, order: "1" }])],
    ["an unknown value type", plugin([{ ...field, valueType: "date" }])],
    ["no capabilities", plugin([{ ...field, capabilities: [] }])],
    ["a repeated capability", plugin([{ ...field, capabilities: ["display", "display"] }])],
    ["an unknown capability", plugin([{ ...field, capabilities: ["sort"] }])],
    ["a choice field without choices", plugin([{ ...field, valueType: "choice" }])],
    ["a choice field with no choices", plugin([{ ...choice, choices: [] }])],
    ["51 choices", plugin([{ ...choice, choices: Array.from({ length: 51 }, (_, index) => ({ value: `v${index}`, label: `V${index}` })) }])],
    ["an empty choice value", plugin([{ ...choice, choices: [{ value: "", label: "Empty" }] }])],
    ["a blank choice label", plugin([{ ...choice, choices: [{ value: "a", label: " " }] }])],
    ["choices on a text field", plugin([{ ...field, choices: [{ value: "a", label: "A" }] }])],
    ["a misspelled order member", plugin([{ ...widget, ordr: -5 }])],
    ["an unknown definition member", plugin([widget], { contributionz: [] })],
    ["field members on a view contribution", plugin([{ ...widget, capabilities: ["display"] }])],
    ["an unknown choice member", plugin([{ ...choice, choices: [{ value: "a", label: "A", lable: "typo" }] }])],
    ["helper functions on a contribution", plugin([{ ...widget, render() {}, describe: () => "x" }])],
  ];

  for (const [label, definition] of cases) {
    it(`agrees on ${label}`, () => {
      const registry = createRegistry([{ source: label, definition }]);
      const accepted = registry.plugins.length === 1;
      const valid = validator("PluginDeclaration")(declarationOf(definition));
      assert.equal(valid, accepted, `schema ${valid ? "accepts" : "rejects"} but registry ${accepted ? "accepts" : "rejects"}: ${JSON.stringify(registry.diagnostics)}`);
    });
  }

  it("leaves to the registry only the rules the specification lists beside the schema", () => {
    const root = validator("PluginDeclaration");
    const registryOnly: readonly (readonly [string, unknown])[] = [
      ["a repeated contribution ID", plugin([widget, { ...widget, point: "sidebar-page" }])],
      ["a repeated choice value", plugin([{ ...choice, choices: [{ value: "a", label: "A" }, { value: "a", label: "Again" }] }])],
      ["an incompatible version", plugin([], { contractVersion: "2.0" })],
      ["a missing mount", plugin([{ point: "sidebar-widget", id: "widget", title: "Widget" }])],
      ["a missing check", plugin([{ ...widget, point: "message-check", progress: "Checking" }], { contractVersion: "1.3" })],
    ];
    for (const [label, definition] of registryOnly) {
      assert.equal(root(declarationOf(definition)), true, label);
      assert.equal(createRegistry([{ source: label, definition }]).plugins.length, 0, label);
    }
  });
});

describe("values the package produces", () => {
  const threadA: ThreadRef = { environmentId: "env-a", threadId: "thread-1" };

  it("scopes conform to their definitions", () => {
    const threadInput = { thread: threadA, project: null, isServerThread: true };
    const inputs = {
      "message-action": { ...threadInput, message: { messageId: "m", text: "", role: "user", private: "dropped" } },
      "composer-below": threadInput,
      "composer-above": threadInput,
      "thread-header": threadInput,
      "cite-button": threadInput,
      "thread-hover-widget": threadInput,
      "sidebar-widget": { activeThread: { ...threadA, extra: "dropped" }, activeProject: null },
      "sidebar-page": { location: { path: "/a/b/", search: JSON.parse('{"__proto__":"x","q":"1"}') } },
      "thread-details-widget": { thread: threadA, project: { environmentId: "env-a", projectId: "p" }, isServerThread: false },
      "right-panel-tab": { thread: threadA, project: null, isServerThread: true, visible: false },
      "composer-button": { thread: { ...threadA, extra: "dropped" }, project: null, isServerThread: true },
      "message-check": {
        thread: threadA,
        project: null,
        isServerThread: true,
        limitReached: false,
        message: { messageId: "m", thread: threadA, project: { environmentId: "env-a", projectId: "p" }, isServerThread: true, providerInstanceId: "codex", model: "gpt", delivery: "queue", text: "dropped" },
      },
      "settings-section": {
        pluginId: "acme.tasks",
        settings: {
          effective: JSON.parse('{"__proto__":["x"],"limit":3}'),
          provenance: { enabled: null, settings: { limit: { layerId: "base", layerName: "Team base", layerKind: "base", revision: 2, extra: "dropped" } } },
          conflicts: [{ code: "constraint_violation", message: "no" }],
          revisions: { baseRevision: 2, personalRevision: 0 },
        },
        targets: [{ target: { kind: "controller" }, status: "active" }, { target: { kind: "agent", agentId: "a", environmentId: "env-a", label: "Devbox" }, status: "inactive", reason: "agent_disconnected" }],
      },
    } as const;
    const definitions = {
      "message-action": "MessageActionScope",
      "composer-below": "ThreadScope",
      "composer-above": "ThreadScope",
      "thread-header": "ThreadScope",
      "cite-button": "ThreadScope",
      "thread-hover-widget": "ThreadScope",
      "sidebar-widget": "SidebarWidgetScope",
      "sidebar-page": "SidebarPageScope",
      "thread-details-widget": "ThreadDetailsWidgetScope",
      "right-panel-tab": "RightPanelTabScope",
      "settings-section": "SettingsSectionScope",
      "composer-button": "ComposerButtonScope",
      "message-check": "MessageCheckScope",
    } as const;
    for (const point of VIEW_POINTS) {
      assert.equal(validator(definitions[point])(createScope(point, inputs[point])), true, `${point}: ${ajv.errorsText()}`);
    }
  });

  it("diagnostics conform to their definition", () => {
    const registry = createRegistry([
      { source: "a", definition: { pluginId: "dup", contractVersion: "1.0", contributions: [] } },
      { source: "b", definition: { pluginId: "dup", contractVersion: "1.0", contributions: [] } },
      { source: "c", definition: { pluginId: "c", contractVersion: 1n, contributions: [] } },
      { source: "d", definition: { pluginId: "d", contractVersion: "1.0", contributions: [{ point: "toolbar", id: "x" }, { point: "sidebar-widget", id: "Y", title: "" }] } },
      { source: "e", definition: null },
    ]);
    assert.ok(registry.diagnostics.length >= 6);
    const diagnostic = validator("Diagnostic");
    for (const entry of registry.diagnostics) assert.equal(diagnostic(entry), true, `${JSON.stringify(entry)}: ${ajv.errorsText()}`);
  });

  it("states conform to their definition", async () => {
    const states: ContributionState[] = [];
    const registry = createRegistry([
      {
        source: "states",
        definition: {
          pluginId: "states.probe",
          contractVersion: "1.0",
          contributions: [
            { point: "sidebar-widget", id: "reporting", title: "Reporting", mount: ({ host }: { host: { reportError(message: string): void } }) => host.reportError("x".repeat(400)) },
            { point: "sidebar-widget", id: "throwing", title: "Throwing", mount() { throw new Error("synthetic"); } },
          ],
        },
      },
    ]);
    for (const entry of registry.contributions("sidebar-widget")) {
      const view = hostView(entry, { element: fakeContainer().element, scope: { activeThread: null, activeProject: null }, host: { reportError() {}, openThread() {}, openPage() {} }, onStateChange: (state) => states.push(state), onError: () => {} });
      view.retry();
      view.suspend("grant-revoked");
      view.dispose();
    }
    assert.ok(states.some((state) => state.status === "failed" && state.code === "reported" && state.message?.length === 200));
    const valid = validator("ContributionState");
    for (const state of states) assert.equal(valid(state), true, `${JSON.stringify(state)}: ${ajv.errorsText()}`);
  });

  it("field entries conform to their definition", () => {
    const status = createRegistry([{ source: "synthetic", definition: synthetic }]).find("thread-field", "kiroshi.synthetic", "status");
    assert.ok(status);
    const rows: ThreadRef[] = [threadA, { environmentId: "env-b", threadId: "thread-1" }];
    const hosted = hostThreadField(status, { threads: rows });
    const entry = validator("FieldEntry");
    for (const row of rows) {
      const value: FieldValue | undefined = hosted.value(row);
      assert.equal(entry({ thread: row, value }), true, ajv.errorsText());
    }
  });

  it("integration declarations agree with checkIntegration on their form", () => {
    const declaration = validator("IntegrationDeclaration");
    for (const [input, wellFormed] of [
      [{ point: "right-panel-tab", contractVersion: "1.0" }, true],
      [{ point: "thread-field", contractVersion: "1.0" }, true],
      [{ point: "settings-section", contractVersion: "1.1" }, true],
      [{ point: "composer-button", contractVersion: "1.2" }, true],
      [{ point: "thread-field", contractVersion: "1.3" }, true],
      [{ point: "composer", contractVersion: "1.0" }, false],
      [{ point: "sidebar-page", contractVersion: "1" }, false],
      [{ point: "sidebar-page" }, false],
    ] as const) {
      assert.equal(declaration(input), wellFormed, JSON.stringify(input));
      assert.equal(checkIntegration(input).ok, wellFormed, JSON.stringify(input));
    }
  });
});
