// Kiroshi's name, its unofficial-build notice and its mark, without JSX so the derivation's
// scripts can read them too. scripts/identity.mjs renders the icons from the mark.

export const KIROSHI_NAME = "Kiroshi";

/** The attribution the T3 Code trademark policy asks a derived build to make prominent. */
export const KIROSHI_UNOFFICIAL_NOTICE =
  "Kiroshi is an unofficial build of the T3 Code web app, made from the T3 Code source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.";

/** The mark, a geometric K in a 64 by 64 box, as polygons drawn with the same winding. */
export const KIROSHI_MARK_SIZE = 64;
export const KIROSHI_MARK_POLYGONS: readonly (readonly (readonly [number, number])[])[] = [
  [
    [12, 10],
    [24, 10],
    [24, 54],
    [12, 54],
  ],
  [
    [24, 26],
    [40, 10],
    [56, 10],
    [24, 42],
  ],
  [
    [32, 32],
    [54, 54],
    [38, 54],
    [24, 40],
  ],
];
export const KIROSHI_MARK_PATH = KIROSHI_MARK_POLYGONS.map((polygon) => `M${polygon.map(([x, y]) => `${x} ${y}`).join("L")}Z`).join("");
