// Kiroshi: the T3 wordmark outline is a protected T3 Tools mark, so this build supplies
// Kiroshi's mark geometry wherever upstream reads the shared wordmark path. See derivation/README.md.
import { KIROSHI_MARK, markPath } from "../kiroshi/host/brand";

/** The box the mark's ink fills. */
export const T3_WORDMARK_VIEWBOX = { x: 310, y: 192, width: 715, height: 854 } as const;

export const T3_WORDMARK_PATH = markPath(...KIROSHI_MARK.letter, KIROSHI_MARK.slash);
