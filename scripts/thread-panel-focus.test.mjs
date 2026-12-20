import assert from "node:assert/strict";
import test from "node:test";
import { requestPanelFocus } from "../derivation/web/kiroshi/panel-focus.ts";

function workspace({ fromMenu = false } = {}) {
  const body = {};
  const composer = {};
  const launcher = {};
  const origin = {
    isConnected: true,
    closest: () => (fromMenu ? {} : null),
  };
  const panel = { activeElement: origin, body, querySelector: () => launcher };
  return { panel, origin, composer, launcher };
}

test("a remounted view cannot replay a handled activation", () => {
  const { panel } = workspace();
  const request = requestPanelFocus(panel, "thread-a", "tab");
  assert.equal(request.take(), true);
  assert.equal(request.take(), false);
});

test("a pending request can be cancelled before the tab settles", () => {
  const { panel } = workspace();
  const request = requestPanelFocus(panel, "thread-a", "tab");
  request.cancel();
  assert.equal(request.take(), false);
});

test("a late mount keeps the composer's focus when the user moved it", () => {
  const { panel, composer, origin } = workspace();
  const request = requestPanelFocus(panel, "thread-a", "tab");
  panel.activeElement = composer;
  assert.equal(request.take(), false);
  panel.activeElement = origin;
  assert.equal(request.take(), false);
});

test("a return to the stock menu trigger preserves explicit activation", () => {
  const { panel, origin, launcher } = workspace({ fromMenu: true });
  const request = requestPanelFocus(panel, "thread-a", "tab");
  origin.isConnected = false;
  panel.activeElement = launcher;
  assert.equal(request.take(), true);
});

test("body focus can complete activation after its origin disconnects", () => {
  const { panel, origin } = workspace();
  const request = requestPanelFocus(panel, "thread-a", "tab");
  origin.isConnected = false;
  panel.activeElement = panel.body;
  assert.equal(request.take(), true);
});

test("body focus does not complete activation while its origin remains connected", () => {
  const { panel } = workspace();
  const request = requestPanelFocus(panel, "thread-a", "tab");
  panel.activeElement = panel.body;
  assert.equal(request.take(), false);
});
