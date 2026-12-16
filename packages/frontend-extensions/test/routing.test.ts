import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createPageLocation, pageHref, parsePageHref } from "../src/index.ts";

describe("page routes", () => {
  it("build the route for a page", () => {
    assert.equal(pageHref("kiroshi.synthetic", "notes"), "/kiroshi/kiroshi.synthetic/notes");
    assert.equal(
      pageHref("kiroshi.synthetic", "notes", { path: "recent/a b", search: { z: "last", page: "2" } }),
      "/kiroshi/kiroshi.synthetic/notes/recent/a%20b?page=2&z=last",
    );
  });

  it("round-trip locations, including encoded characters", () => {
    const locations = [
      { path: "", search: {} },
      { path: "recent", search: { page: "2" } },
      { path: "a b/ü/%/?#", search: { "a b": "c&d", q: "x=y" } },
    ];
    for (const location of locations) {
      const href = pageHref("acme.tools", "board", location);
      assert.deepEqual(parsePageHref(href), { pluginId: "acme.tools", pageId: "board", location }, href);
    }
  });

  it("parse the path under hash history and ignore a fragment", () => {
    assert.deepEqual(parsePageHref("/kiroshi/acme.tools/board/x?y=1#top"), {
      pluginId: "acme.tools",
      pageId: "board",
      location: { path: "x", search: { y: "1" } },
    });
  });

  it("return null for any other route", () => {
    for (const href of [
      "/",
      "/settings/general",
      "/kiroshi",
      "/kiroshi/acme.tools",
      "/kiroshi/Acme/board",
      "/kiroshi/acme.tools/Board",
      "kiroshi/acme.tools/board",
      "/kiroshix/acme.tools/board",
      "/kiroshi/acme.tools/board/a%2Fb",
      "/kiroshi/acme.tools/board/%E0%A4%A",
    ]) {
      assert.equal(parsePageHref(href), null, href);
    }
  });

  it("reject invalid IDs when building", () => {
    assert.throws(() => pageHref("Acme", "board"), /invalid plugin ID/);
    assert.throws(() => pageHref("acme", "Board"), /invalid page ID/);
  });

  it("keep own search keys that name Object.prototype members", () => {
    const own = (search: Readonly<Record<string, string>>, key: string) => Object.getOwnPropertyDescriptor(search, key)?.value;
    const search = JSON.parse('{"__proto__":"x","constructor":"y","toString":"z"}') as Record<string, string>;
    assert.equal(own(search, "__proto__"), "x", "the input has an own __proto__ key");
    const location = createPageLocation({ path: "", search });
    assert.deepEqual(Object.keys(location.search), ["__proto__", "constructor", "toString"]);
    assert.equal(own(location.search, "__proto__"), "x");
    assert.equal(Object.getPrototypeOf(location.search), Object.prototype);
    const href = pageHref("acme.tools", "board", location);
    assert.equal(href, "/kiroshi/acme.tools/board?__proto__=x&constructor=y&toString=z");
    const parsed = parsePageHref(href);
    assert.deepEqual(parsed && Object.keys(parsed.location.search), ["__proto__", "constructor", "toString"]);
    assert.equal(parsed && own(parsed.location.search, "__proto__"), "x");
    assert.equal(parsed && own(parsed.location.search, "constructor"), "y");
  });
});
