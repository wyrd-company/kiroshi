import assert from "node:assert/strict";
import test from "node:test";
import { iconMask, visibleComposerButtons } from "../derivation/web/kiroshi/composer-buttons.ts";

const [BUTTON, GAP, MARGINS, NATURAL] = [28, 4, 8, 300];
const regionWidth = (icons) => icons * BUTTON + (icons - 1) * GAP + MARGINS;

/** The widths one row of `row` pixels gives when the region now shows `icons`. */
const widths = (row, icons) => ({
  controls: row - regionWidth(icons),
  controlsNatural: NATURAL,
  region: regionWidth(icons),
  button: BUTTON,
  gap: GAP,
  margins: MARGINS,
});

test("shows every button that fits, then keeps the menu's own place", () => {
  const shownAt = (row) => visibleComposerButtons(4, widths(row, 1));
  assert.equal(shownAt(NATURAL + regionWidth(4) + 2), 4);
  assert.equal(shownAt(NATURAL + regionWidth(4) + 1), 2, "three icons fit: two buttons and the menu");
  assert.equal(shownAt(NATURAL + regionWidth(2) + 2), 1);
  assert.equal(shownAt(NATURAL + regionWidth(1)), 0, "the menu alone");
  assert.equal(shownAt(100), 0, "the menu stays when even the stock controls do not fit");
});

test("the answer does not depend on what shows now, so it cannot oscillate", () => {
  for (let row = 200; row <= 700; row += 1) {
    const answers = [1, 2, 3, 4, 9].map((icons) => visibleComposerButtons(9, widths(row, icons)));
    assert.equal(new Set(answers).size, 1, `${row}px: ${answers}`);
  }
});

test("leaves the stock controls their full size while more than one icon shows", () => {
  for (let count = 2; count <= 12; count += 1) {
    for (let row = 200; row <= 900; row += 1) {
      const visible = visibleComposerButtons(count, widths(row, 1));
      const icons = visible === count ? count : visible + 1;
      if (icons > 1) assert.ok(row - regionWidth(icons) >= NATURAL, `${count} buttons, ${row}px`);
    }
  }
});

test("a single button is always its own, and unmeasured controls get the menu", () => {
  assert.equal(visibleComposerButtons(0, null), 0);
  assert.equal(visibleComposerButtons(1, null), 1);
  assert.equal(visibleComposerButtons(1, widths(100, 1)), 1);
  assert.equal(visibleComposerButtons(2, null), 0);
});

test("an icon stays inside its mask's URL", () => {
  assert.equal(iconMask(`<svg a='1' b="2">#)</svg>`), `url("data:image/svg+xml,${encodeURIComponent(`<svg a='1' b="2">#)</svg>`)}")`);
  assert.doesNotMatch(iconMask(`"<svg>"\\`).slice(5, -2), /["\\]/);
});
