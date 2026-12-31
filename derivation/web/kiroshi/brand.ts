// Kiroshi's name, its unofficial-build notice and its mark, without JSX so the derivation's
// scripts can read them too. scripts/identity.mjs renders the icons from the mark.

export const KIROSHI_NAME = "Kiroshi";

/** The attribution the T3 Code trademark policy asks a derived build to make prominent. */
export const KIROSHI_UNOFFICIAL_NOTICE =
  "Kiroshi is an unofficial build of the T3 Code web app, made from the T3 Code source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.";

type Polygon = readonly (readonly [x: number, y: number])[];

/** One drawing of the mark, in a square with the room an app icon leaves around it. */
export interface MarkDrawing {
  readonly size: number;
  readonly letter: readonly Polygon[];
  readonly slash: Polygon;
}

export const KIROSHI_PINK = "#fc036a";

/** The mark. scripts/identity.test.mjs checks that every other file with the logo draws the same. */
export const KIROSHI_MARK: MarkDrawing = {
  size: 1254,
  letter: [
    [[310, 479], [406, 383], [406, 708], [310, 804]],
    [[444, 333], [585, 192], [585, 529], [444, 670]],
    [[458, 872], [585, 745], [585, 919], [458, 1046]],
    [[621, 703], [661, 663], [778, 663], [1025, 919], [837, 919]],
  ],
  slash: [[310, 856], [806, 360], [1020, 360], [751, 622], [663, 622], [310, 975]],
};

/** The mark's cut for 48 pixels and less, with wider gaps and edges that fall on whole pixels at 16. */
export const KIROSHI_MARK_SMALL: MarkDrawing = {
  size: 32,
  letter: [
    [[4, 12], [8, 8], [8, 17], [4, 21]],
    [[10, 6], [14, 2], [14, 11], [10, 15]],
    [[10, 23], [14, 19], [14, 26], [10, 30]],
    [[15, 19], [16, 18], [20, 18], [28, 26], [22, 26]],
  ],
  slash: [[4, 23], [19, 8], [27, 8], [19, 16], [15, 16], [4, 27]],
};

export const markPath = (...polygons: readonly Polygon[]) => polygons.map((polygon) => `M${polygon.map(([x, y]) => `${x} ${y}`).join("L")}Z`).join("");
