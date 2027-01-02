import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CONTRACT_VERSION,
  CONTRIBUTIONS_MAX,
  EXTENSION_POINTS,
  EXTENSION_POINTS_THROUGH_13,
  SUPPORTED_CONTRACT_VERSIONS,
  checkContractVersion,
  checkIntegration,
  createRegistry,
} from "../src/index.ts";
import companion, { COMPANION_PLUGIN_ID } from "../fixtures/synthetic-companion.ts";
import synthetic, { SYNTHETIC_PLUGIN_ID } from "../fixtures/synthetic-plugin.ts";

const widget = (id: string, extra: Record<string, unknown> = {}) => ({
  point: "sidebar-widget",
  id,
  title: `Widget ${id}`,
  mount() {},
  ...extra,
});

const plugin = (pluginId: string, contributions: unknown[], ...version: [unknown?]) => ({
  pluginId,
  contractVersion: version.length === 0 ? "1.0" : version[0],
  contributions,
});

describe("synthetic fixtures", () => {
  it("register every extension point through 1.3 with no diagnostics", () => {
    const registry = createRegistry([
      { source: "fixtures/synthetic-plugin.ts", definition: synthetic, granted: ["message.check"] },
      { source: "fixtures/synthetic-companion.ts", definition: companion },
    ]);
    assert.deepEqual(registry.diagnostics, []);
    assert.deepEqual(
      registry.plugins.map((entry) => entry.pluginId),
      [SYNTHETIC_PLUGIN_ID, COMPANION_PLUGIN_ID],
    );
    for (const point of EXTENSION_POINTS_THROUGH_13) {
      assert.equal(registry.isEmpty(point), false, point);
      assert.ok(registry.find(point, SYNTHETIC_PLUGIN_ID, synthetic.contributions.find((c) => c.point === point)!.id), point);
    }
    assert.deepEqual(
      registry.contributions("thread-field").map((field) => [field.qualifiedId, field.valueType, field.capabilities]),
      [
        ["kiroshi.synthetic/status", "choice", ["display", "group", "filter"]],
        ["kiroshi.synthetic-companion/turn-count", "number", ["display", "filter"]],
      ],
    );
  });

  it("orders by order, then plugin ID, then contribution ID", () => {
    const registry = createRegistry([
      { source: "b", definition: plugin("b.plugin", [widget("zeta"), widget("alpha"), widget("late", { order: 3 })]) },
      { source: "a", definition: plugin("a.plugin", [widget("zeta"), widget("early", { order: -3 })]) },
      { source: "synthetic", definition: synthetic },
      { source: "companion", definition: companion },
    ]);
    assert.deepEqual(
      registry.contributions("sidebar-widget").map((entry) => entry.qualifiedId),
      [
        "kiroshi.synthetic-companion/pulse",
        "a.plugin/early",
        "a.plugin/zeta",
        "b.plugin/alpha",
        "b.plugin/zeta",
        "kiroshi.synthetic/summary",
        "b.plugin/late",
      ],
    );
  });

  it("keeps validated metadata when the plugin later mutates its definition", () => {
    const definition = plugin("mutable", [widget("one")]);
    const registry = createRegistry([{ source: "mutable", definition }]);
    (definition.contributions[0] as { title: string }).title = "Changed";
    assert.equal(registry.contributions("sidebar-widget")[0]?.title, "Widget one");
    assert.ok(Object.isFrozen(registry.contributions("sidebar-widget")[0]));
  });
});

describe("no plugins", () => {
  it("leaves every extension point empty", () => {
    for (const registry of [createRegistry([]), createRegistry([{ source: "broken", definition: null }])]) {
      assert.equal(registry.isEmpty(), true);
      for (const point of EXTENSION_POINTS) {
        assert.equal(registry.isEmpty(point), true, point);
        assert.deepEqual(registry.contributions(point), [], point);
      }
      assert.deepEqual(registry.plugins, []);
    }
  });
});

describe("duplicates", () => {
  it("rejects a plugin that declares one contribution ID twice and keeps other plugins", () => {
    const registry = createRegistry([
      {
        source: "dup@1.0.0",
        definition: plugin("dup.plugin", [
          widget("same"),
          { point: "right-panel-tab", id: "same", title: "Tab", mount() {} },
          widget("unique"),
        ]),
      },
      { source: "synthetic", definition: synthetic },
    ]);
    assert.deepEqual(registry.diagnostics, [
      {
        code: "duplicate-contribution",
        source: "dup@1.0.0",
        pluginId: "dup.plugin",
        contributionId: "same",
        message: 'contribution id "same" is declared 2 times, at sidebar-widget, right-panel-tab',
      },
    ]);
    assert.deepEqual(registry.plugins.map((entry) => entry.pluginId), [SYNTHETIC_PLUGIN_ID]);
    assert.equal(registry.find("sidebar-widget", "dup.plugin", "unique"), undefined);
    assert.equal(registry.contributions("sidebar-widget").length, 1);
  });

  it("rejects every bundle that claims the same plugin ID and keeps other plugins", () => {
    const registry = createRegistry([
      { source: "first@1.0.0", definition: plugin("same.plugin", [widget("one")]) },
      { source: "synthetic", definition: synthetic },
      { source: "second@2.0.0", definition: plugin("same.plugin", [widget("two")]) },
    ]);
    assert.deepEqual(
      registry.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.source, diagnostic.pluginId, diagnostic.message]),
      [
        ["duplicate-plugin", "first@1.0.0", "same.plugin", "plugin same.plugin is defined by 2 bundles: first@1.0.0, second@2.0.0"],
        ["duplicate-plugin", "second@2.0.0", "same.plugin", "plugin same.plugin is defined by 2 bundles: first@1.0.0, second@2.0.0"],
      ],
    );
    assert.deepEqual(registry.plugins.map((entry) => entry.pluginId), [SYNTHETIC_PLUGIN_ID]);
  });

  it("allows the same contribution ID in different plugins", () => {
    const registry = createRegistry([
      { source: "a", definition: plugin("a.plugin", [widget("same")]) },
      { source: "b", definition: plugin("b.plugin", [widget("same")]) },
    ]);
    assert.deepEqual(registry.diagnostics, []);
    assert.deepEqual(registry.contributions("sidebar-widget").map((entry) => entry.qualifiedId), ["a.plugin/same", "b.plugin/same"]);
  });
});

describe("contract versions", () => {
  it("registers 1.5 and also supports 1.0 to 1.4", () => {
    assert.equal(CONTRACT_VERSION, "1.5");
    assert.deepEqual(SUPPORTED_CONTRACT_VERSIONS, ["1.0", "1.1", "1.2", "1.3", "1.4", "1.5"]);
    for (const version of SUPPORTED_CONTRACT_VERSIONS) assert.deepEqual(checkContractVersion(version), { ok: true });
  });

  it("offers settings-section only from 1.1", () => {
    const section = { point: "settings-section", id: "section", title: "Section", mount() {} };
    const early = createRegistry([{ source: "test", definition: plugin("p", [section]) }]);
    assert.equal(early.plugins.length, 0);
    assert.equal(early.diagnostics[0]?.code, "unknown-extension-point");
    assert.match(early.diagnostics[0]?.message ?? "", /needs contractVersion 1\.1/);
    assert.equal(createRegistry([{ source: "test", definition: plugin("p", [section], "1.1") }]).contributions("settings-section").length, 1);
    assert.equal(checkIntegration({ point: "settings-section", contractVersion: "1.0" }).ok, false);
  });

  it("offers composer-button only from 1.2, with its validated icon", () => {
    const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>';
    const button = { point: "composer-button", id: "button", title: "Button", icon, mount() {} };
    const early = createRegistry([{ source: "test", definition: plugin("p", [button], "1.1") }]);
    assert.match(early.diagnostics[0]?.message ?? "", /needs contractVersion 1\.2/);
    assert.equal(checkIntegration({ point: "composer-button", contractVersion: "1.1" }).ok, false);
    const registry = createRegistry([{ source: "test", definition: plugin("p", [button], "1.2") }]);
    button.icon = "changed";
    assert.equal(registry.contributions("composer-button")[0]?.icon, icon);
  });

  it("offers message-check only from 1.3, and leaves it out without the declared use", () => {
    const check = { point: "message-check", id: "check", title: "Check", progress: "Checking", check: () => ({ action: "send" }), mount() {} };
    const widget = { point: "sidebar-widget", id: "widget", title: "Widget", mount() {} };
    const early = createRegistry([{ source: "test", definition: plugin("p", [check], "1.2"), granted: ["message.check"] }]);
    assert.match(early.diagnostics[0]?.message ?? "", /needs contractVersion 1\.3/);
    assert.equal(checkIntegration({ point: "message-check", contractVersion: "1.2" }).ok, false);

    for (const granted of [undefined, [], ["thread.read", "message.check:other"]]) {
      const without = createRegistry([{ source: "test", definition: plugin("p", [check, widget], "1.3"), ...(granted ? { granted } : {}) }]);
      assert.deepEqual(without.diagnostics, []);
      assert.equal(without.isEmpty("message-check"), true);
      assert.equal(without.find("message-check", "p", "check"), undefined);
      assert.equal(without.contributions("sidebar-widget").length, 1, "the rest of the plugin works");
    }
    const [registered] = createRegistry([{ source: "test", definition: plugin("p", [check], "1.3"), granted: ["message.check"] }]).contributions("message-check");
    assert.equal(registered?.check, check.check);
    assert.deepEqual([registered?.progress, registered?.tone], ["Checking", "neutral"]);
  });

  it("asks how a page and a field are shown from 1.3, and loads the ones written before it as they are", () => {
    const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>';
    const page = { point: "sidebar-page", id: "page", title: "Page", mount() {} };
    const field = { point: "thread-field", id: "field", title: "Field", valueType: "text", capabilities: ["filter"], observe() {} };
    const load = (contributions: unknown[], version: string) => createRegistry([{ source: "test", definition: plugin("p", contributions, version) }]);
    const messages = (contributions: unknown[], version: string) => load(contributions, version).diagnostics.map(({ message }) => message);

    for (const version of ["1.0", "1.1", "1.2"]) {
      const earlier = load([page, field], version);
      assert.deepEqual(earlier.diagnostics, [], version);
      assert.equal(earlier.contributions("sidebar-page")[0]?.icon, undefined);
      assert.equal(earlier.contributions("thread-field")[0]?.singular, undefined);
    }
    assert.deepEqual(messages([{ ...page, icon }, { ...field, plural: "fields" }], "1.2"), [
      'contribution "page" icon needs contractVersion 1.3',
      'contribution "field" plural needs contractVersion 1.3',
    ]);

    const shown = load([{ ...page, icon }, { ...field, icon, singular: "field", plural: "fields" }], "1.3");
    assert.deepEqual(shown.diagnostics, []);
    assert.equal(shown.contributions("sidebar-page")[0]?.icon, icon);
    assert.deepEqual(
      (({ icon, singular, plural }) => ({ icon, singular, plural }))(shown.contributions("thread-field")[0]!),
      { icon, singular: "field", plural: "fields" },
    );
    assert.deepEqual(messages([page, { ...field, icon: "+", singular: " " }], "1.3").map((message) => message.replace(/ must be a standalone.*/, " is no image")), [
      'contribution "page" icon is no image',
      'contribution "field" icon is no image',
      'contribution "field" singular must not be blank',
      'contribution "field" plural must be a string',
    ]);
  });

  it("checks what the schema cannot say about an icon", (t) => {
    const image = (text: string) => `<svg xmlns="http://www.w3.org/2000/svg"><title>${text}</title></svg>`;
    const room = 8192 - image("").length;
    const accepts = (icon: string) =>
      createRegistry([{ source: "test", definition: plugin("p", [{ point: "composer-button", id: "button", title: "Button", icon, mount() {} }], "1.2") }]).diagnostics.length === 0;
    assert.equal(accepts(image("x".repeat(room))), true);
    assert.equal(accepts(image("é".repeat(room / 2 + 1))), false, "the limit counts bytes, not characters");
    assert.equal(accepts(image("\ud800")), false, "a lone surrogate has no UTF-8 form");

    // Node has no XML parser, so this stands in for the browser's answers.
    class DOMParser {
      parseFromString(text: string) {
        const namespaceURI = text.includes("data-xmlns") ? null : "http://www.w3.org/2000/svg";
        return { documentElement: { localName: "svg", namespaceURI }, querySelector: () => (text.includes("broken") ? {} : null) };
      }
    }
    Object.assign(globalThis, { DOMParser });
    t.after(() => Reflect.deleteProperty(globalThis, "DOMParser"));
    assert.equal(accepts(image("whole")), true);
    assert.equal(accepts(image("broken")), false);
    assert.equal(accepts(image("whole").replace("xmlns", "data-xmlns")), false, "the root is not in the SVG namespace");
  });

  for (const version of ["2.0", "1.6", "0.9", "0.0"]) {
    it(`rejects incompatible ${version} and registers nothing from that plugin`, () => {
      const registry = createRegistry([
        { source: "newer", definition: plugin("versioned", [widget("one")], version) },
        { source: "synthetic", definition: synthetic },
      ]);
      assert.deepEqual(registry.diagnostics, [
        {
          code: "incompatible-contract-version",
          source: "newer",
          pluginId: "versioned",
          message: `contract version ${version} is not supported by runtime 1.5`,
        },
      ]);
      assert.deepEqual(registry.plugins.map((entry) => entry.pluginId), [SYNTHETIC_PLUGIN_ID]);
    });
  }

  for (const version of ["1", "v1.0", "1.0.0", "01.0", " 1.0", 1, null, undefined]) {
    it(`rejects malformed ${JSON.stringify(version)}`, () => {
      const registry = createRegistry([{ source: "bad", definition: plugin("versioned", [widget("one")], version) }]);
      assert.deepEqual(registry.diagnostics.map((diagnostic) => diagnostic.code), ["invalid-contract-version"]);
      assert.equal(registry.isEmpty(), true);
    });
  }
});

describe("malformed bundles", () => {
  const neighbor = { source: "neighbor", definition: plugin("valid.neighbor", [widget("kept")]) };
  const load = (definition: unknown) => {
    const registry = createRegistry([{ source: "malformed", definition }, neighbor]);
    assert.deepEqual(registry.plugins.map((entry) => entry.pluginId), ["valid.neighbor"], "the valid neighbor still registers");
    assert.equal(registry.find("sidebar-widget", "valid.neighbor", "kept")?.title, "Widget kept");
    assert.ok(registry.diagnostics.length > 0);
    assert.ok(registry.diagnostics.every((diagnostic) => diagnostic.source === "malformed"), JSON.stringify(registry.diagnostics));
    return registry.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message]);
  };

  it("rejects a sparse contributions array", () => {
    assert.deepEqual(load(plugin("sparse", [, widget("one")])), [["invalid-contribution", "contribution 0 must be an object"]]);
  });

  it("rejects a bigint contract version without throwing", () => {
    assert.deepEqual(load(plugin("big", [widget("one")], 1n)), [["invalid-contract-version", "contract version 1n is not MAJOR.MINOR"]]);
    assert.deepEqual(checkIntegration({ point: "sidebar-widget", contractVersion: 1n }), {
      ok: false,
      code: "invalid-contract-version",
      message: "sidebar-widget: contract version 1n is not MAJOR.MINOR",
    });
  });

  it("rejects a sparse capabilities array", () => {
    const field = { point: "thread-field", id: "f", title: "F", valueType: "text", observe() {} };
    assert.deepEqual(load(plugin("sparse-capabilities", [{ ...field, capabilities: [, "display"] }])), [
      ["invalid-contribution", 'contribution "f" capabilities must list one or more distinct values of display, group, filter'],
    ]);
  });

  it("rejects a definition whose properties throw when read", () => {
    const throwing = Object.defineProperty({ contractVersion: "1.0", contributions: [] }, "pluginId", {
      get() {
        throw new Error("synthetic getter");
      },
    });
    assert.deepEqual(load(throwing), [["invalid-definition", "reading the definition threw Error: synthetic getter"]]);
    const contribution = Object.defineProperty({ point: "sidebar-widget", id: "x", mount() {} }, "title", {
      get() {
        throw new TypeError("synthetic title");
      },
    });
    assert.deepEqual(load(plugin("throwing-contribution", [contribution])), [
      ["invalid-definition", "reading the definition threw TypeError: synthetic title"],
    ]);
    assert.deepEqual(load(new Proxy({}, { get() { throw new RangeError("synthetic proxy"); } })), [
      ["invalid-definition", "reading the definition threw RangeError: synthetic proxy"],
    ]);
  });

  it("rejects a point that cannot be converted to a string, with a valid ID", () => {
    assert.deepEqual(load(plugin("odd-point", [{ ...widget("one"), point: Object.create(null) }])), [
      ["unknown-extension-point", 'contribution "one" names unknown extension point {}'],
    ]);
    assert.deepEqual(load(plugin("symbol-point", [{ ...widget("one"), point: Symbol("point") }])), [
      ["unknown-extension-point", 'contribution "one" names unknown extension point a symbol'],
    ]);
  });

  it("does not read the contributions of an incompatible definition", () => {
    let reads = 0;
    const future = Object.defineProperty({ pluginId: "future.plugin", contractVersion: "2.0" }, "contributions", {
      get() {
        reads += 1;
        throw new Error("a future definition shape");
      },
    });
    assert.deepEqual(load(future), [["incompatible-contract-version", "contract version 2.0 is not supported by runtime 1.5"]]);
    assert.equal(reads, 0, "the contributions getter never runs");
  });

  it("rejects more contributions than the limit without reading them all", () => {
    const huge = new Array(2 ** 31);
    assert.deepEqual(load(plugin("huge", huge)), [["invalid-definition", `contributions must list at most ${CONTRIBUTIONS_MAX} contributions`]]);
  });

  it("registers the values it validated when a getter changes its answer", () => {
    let reads = 0;
    const shifting = Object.defineProperty({ id: "shifty", title: "Shifty", mount() {} }, "point", {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? "sidebar-widget" : "not-a-point";
      },
    });
    const registry = createRegistry([{ source: "shifting", definition: plugin("shifting", [shifting]) }]);
    assert.deepEqual(registry.diagnostics, []);
    assert.equal(registry.find("sidebar-widget", "shifting", "shifty")?.point, "sidebar-widget");
    assert.equal(reads, 1, "each property is read once");
  });
});

describe("declaration members", () => {
  const neighbor = { source: "neighbor", definition: plugin("valid.neighbor", [widget("kept")]) };
  const load = (definition: unknown) => {
    const registry = createRegistry([{ source: "members", definition }, neighbor]);
    assert.deepEqual(registry.plugins.map((entry) => entry.pluginId), ["valid.neighbor"], "the valid neighbor still registers");
    return registry.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message]);
  };

  it("rejects a misspelled declaration member that the schema does not define", () => {
    assert.deepEqual(load(plugin("typo", [widget("one", { ordr: -5 })])), [["invalid-contribution", 'contribution "one" has unknown member "ordr"']]);
  });

  it("rejects unknown data members of a definition, a view contribution and a choice", () => {
    assert.deepEqual(load({ ...plugin("extra", [widget("one")]), contributionz: [] }), [["invalid-definition", 'the definition has unknown member "contributionz"']]);
    assert.deepEqual(load(plugin("view-field", [widget("one", { capabilities: ["display"] })])), [["invalid-contribution", 'contribution "one" has unknown member "capabilities"']]);
    const choice = { point: "thread-field", id: "c", title: "C", valueType: "choice", capabilities: ["display"], choices: [{ value: "a", label: "A", lable: "typo" }], observe() {} };
    assert.deepEqual(load(plugin("choice-typo", [choice])), [["invalid-contribution", 'contribution "c" choice "a" has unknown member "lable"']]);
  });

  it("allows functions besides mount and observe on a contribution", () => {
    const registry = createRegistry([{ source: "helpers", definition: plugin("helpers", [widget("one", { render() {}, describe: () => "x" })]) }]);
    assert.deepEqual(registry.diagnostics, []);
    assert.equal(registry.plugins.length, 1);
  });

  it("reads capabilities once, keeping a first value that is not an array", () => {
    let reads = 0;
    const field = Object.defineProperty({ point: "thread-field", id: "f", title: "F", valueType: "text", observe() {} }, "capabilities", {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? "display" : ["display"];
      },
    });
    assert.deepEqual(load(plugin("shifting-capabilities", [field])), [
      ["invalid-contribution", 'contribution "f" capabilities must list one or more distinct values of display, group, filter'],
    ]);
    assert.equal(reads, 1);
  });
});

describe("integration declarations", () => {
  it("accepts each extension point at the supported version", () => {
    for (const point of EXTENSION_POINTS) {
      const contractVersion = point === "sidebar-widget" ? "1.3" : CONTRACT_VERSION;
      assert.deepEqual(checkIntegration({ point, contractVersion }), { ok: true });
    }
  });

  it("names the point and reason for an unsupported declaration", () => {
    assert.deepEqual(checkIntegration({ point: "right-panel-tab", contractVersion: "2.0" }), {
      ok: false,
      code: "incompatible-contract-version",
      message: "right-panel-tab: contract version 2.0 is not supported by runtime 1.5",
    });
    assert.deepEqual(checkIntegration({ point: "sidebar-page", contractVersion: "1" }), {
      ok: false,
      code: "invalid-contract-version",
      message: 'sidebar-page: contract version "1" is not MAJOR.MINOR',
    });
    assert.deepEqual(checkIntegration({ point: "toolbar", contractVersion: "1.0" }), {
      ok: false,
      code: "unknown-extension-point",
      message:
        'extension point "toolbar" is not one of sidebar-widget, sidebar-page, thread-details-widget, right-panel-tab, thread-field, settings-section, composer-button, message-check, message-action, composer-below, thread-header, composer-above, cite-button, thread-hover-widget, thread-menu, group-menu, link-menu',
    });
    assert.equal(checkIntegration(null).ok, false);
  });
});

describe("definition validation", () => {
  const codes = (definition: unknown) =>
    createRegistry([{ source: "test", definition }]).diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.message]);

  it("rejects a default export that is not a definition", () => {
    assert.deepEqual(codes("module"), [["invalid-definition", "the bundle's default export must be a plugin definition object"]]);
    assert.deepEqual(codes({ pluginId: "p", contractVersion: "1.0", contributions: {} }), [["invalid-definition", "contributions must be an array"]]);
  });

  it("rejects invalid plugin IDs", () => {
    for (const pluginId of ["", "Upper", "a..b", "-a", "a-", "a/b", "@scope/name", "a".repeat(65), 7]) {
      assert.deepEqual(codes(plugin(pluginId as string, [])).map(([code]) => code), ["invalid-plugin-id"], String(pluginId));
    }
    assert.deepEqual(codes(plugin("a".repeat(64), [])), []);
    assert.deepEqual(codes(plugin("acme.tools-2", [])), []);
  });

  it("rejects unknown extension points", () => {
    assert.deepEqual(codes(plugin("p", [{ ...widget("one"), point: "toolbar" }])), [
      ["unknown-extension-point", 'contribution "one" names unknown extension point "toolbar"'],
    ]);
  });

  it("reports every problem in a contribution", () => {
    assert.deepEqual(codes(plugin("p", [{ point: "sidebar-page", id: "Bad Id", title: " ", order: 1.5 }])), [
      ["invalid-contribution-id", 'contribution "Bad Id" id must match ^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$ with at most 48 characters'],
      ["invalid-contribution", 'contribution "Bad Id" title must not be blank'],
      ["invalid-contribution", 'contribution "Bad Id" order must be an integer from -1000 to 1000'],
      ["invalid-contribution", 'contribution "Bad Id" mount must be a function'],
    ]);
  });

  it("checks titles and order bounds", () => {
    assert.equal(codes(plugin("p", [widget("one", { title: "x".repeat(61) })])).length, 1);
    assert.equal(codes(plugin("p", [widget("one", { title: "x".repeat(60) })])).length, 0);
    assert.equal(codes(plugin("p", [widget("one", { title: "tab\there" })])).length, 1);
    assert.equal(codes(plugin("p", [widget("one", { order: 1001 })])).length, 1);
    assert.equal(codes(plugin("p", [widget("one", { order: -1000 })])).length, 0);
  });

  it("counts titles and choice values in Unicode code points, as the schema does", () => {
    const sixty = `${"A".repeat(58)} 🛠`;
    assert.equal([...sixty].length, 60);
    assert.equal(sixty.length, 61, "the emoji takes two UTF-16 code units");
    assert.deepEqual(codes(plugin("p", [widget("one", { title: sixty })])), []);
    assert.equal(codes(plugin("p", [widget("one", { title: `A${sixty}` })])).length, 1);
    const choiceField = (value: string) => ({
      point: "thread-field",
      id: "field",
      title: "Field",
      valueType: "choice",
      capabilities: ["display"],
      choices: [{ value, label: sixty }],
      observe() {},
    });
    const twoHundred = `${"a".repeat(199)}🛠`;
    assert.deepEqual(codes(plugin("p", [choiceField(twoHundred)])), []);
    assert.equal(codes(plugin("p", [choiceField(`a${twoHundred}`)])).length, 1);
  });

  it("checks thread field declarations", () => {
    const field = (extra: Record<string, unknown>) => ({
      point: "thread-field",
      id: "field",
      title: "Field",
      valueType: "text",
      capabilities: ["display"],
      observe() {},
      ...extra,
    });
    assert.deepEqual(codes(plugin("p", [field({})])), []);
    assert.deepEqual(codes(plugin("p", [field({ valueType: "date" })])).map(([, message]) => message), [
      'contribution "field" valueType must be one of text, number, boolean, choice',
    ]);
    for (const capabilities of [[], ["display", "display"], ["sort"], "display"]) {
      assert.equal(codes(plugin("p", [field({ capabilities })])).length, 1, JSON.stringify(capabilities));
    }
    assert.deepEqual(codes(plugin("p", [field({ valueType: "choice" })])).map(([, message]) => message), [
      'contribution "field" choices must list 1 to 50 choices',
    ]);
    assert.deepEqual(
      codes(plugin("p", [field({ valueType: "choice", choices: [{ value: "a", label: "A" }, { value: "a", label: "Again" }] })])).map(([, m]) => m),
      ['contribution "field" choice value "a" repeats'],
    );
    assert.deepEqual(codes(plugin("p", [field({ choices: [{ value: "a", label: "A" }] })])).map(([, m]) => m), [
      'contribution "field" choices is only allowed when valueType is choice',
    ]);
    assert.deepEqual(codes(plugin("p", [field({ observe: undefined })])).map(([, m]) => m), ['contribution "field" observe must be a function']);
  });
});

it("uses the package image only for a panel without its own icon, including older plugins", () => {
  const image = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="3"/></svg>';
  const tab = { point: "right-panel-tab", id: "notes", title: "Notes", mount() {} };
  const registry = createRegistry([
    { source: "old", definition: plugin("old", [tab, widget("row")]), packageIcon: image },
    { source: "invalid", definition: plugin("invalid", [tab]), packageIcon: "missing" },
    { source: "new", definition: plugin("new", [{ ...tab, icon: image }], "1.4"), packageIcon: image.replace("circle", "rect") },
  ]);
  assert.deepEqual(registry.diagnostics, []);
  assert.equal(registry.find("right-panel-tab", "old", "notes")?.icon, image);
  assert.equal(registry.find("sidebar-widget", "old", "row")?.icon, undefined);
  assert.equal(registry.find("right-panel-tab", "new", "notes")?.icon, image);
  assert.equal(registry.find("right-panel-tab", "invalid", "notes")?.icon, undefined);
});

it("retains a page's dot observer only from 1.4, without calling it", () => {
  const observeDot = () => assert.fail("registration invoked the observer");
  const page = { point: "sidebar-page", id: "page", title: "Page", mount() {}, icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"></svg>', observeDot };
  const load = (version: string) => createRegistry([{ source: "test", definition: plugin("p", [page], version) }]);
  assert.deepEqual(load("1.3").diagnostics, []);
  assert.equal(load("1.3").contributions("sidebar-page")[0]?.observeDot, undefined);
  const registered = load("1.4").contributions("sidebar-page")[0];
  Object.assign(page, { observeDot: true });
  assert.equal(registered?.observeDot, observeDot);
  assert.match(load("1.4").diagnostics[0]!.message, /observeDot must be a function/u);
});
