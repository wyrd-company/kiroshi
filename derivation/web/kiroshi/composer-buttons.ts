/** The widths, in pixels, that decide how many composer buttons fit. */
export interface ComposerButtonWidths {
  /** What the stock controls have now, and what they need to show everything at full size. */
  readonly controls: number;
  readonly controlsNatural: number;
  /** What the Kiroshi region takes now, with its margins. */
  readonly region: number;
  /** One button, the gap between two, and the region's margins. */
  readonly button: number;
  readonly gap: number;
  readonly margins: number;
}

/** Keeps rounding in the measured widths from costing a stock control its label. */
const SLACK_PX = 2;

/**
 * How many of `count` icons to show in `room`, with the rest in one menu that takes a place of its
 * own. One icon always stays: a single one itself, and otherwise the menu.
 */
export function visibleIcons(count: number, room: number, icon: number, gap: number): number {
  const places = Math.max(1, Math.floor((room + gap) / (icon + gap)));
  return places >= count ? count : places - 1;
}

/**
 * How many of `count` buttons to show, with the rest in the Kiroshi menu. The region and the stock
 * controls share one row, so what one gives up the other gains: the answer does not depend on how
 * many buttons show now, and showing it cannot change it.
 */
export function visibleComposerButtons(count: number, widths: ComposerButtonWidths | null): number {
  if (count <= 1) return count;
  if (widths === null) return 0;
  const { controls, controlsNatural, region, button, gap, margins } = widths;
  return visibleIcons(count, controls + region - controlsNatural - margins - SLACK_PX, button, gap);
}

/** An SVG image as a CSS mask, which runs no scripts and loads nothing. */
export function iconMask(icon: string): string {
  return `url("data:image/svg+xml,${encodeURIComponent(icon)}")`;
}
