// Kiroshi: the T3 wordmark outline is a protected T3 Tools mark, so this build supplies
// Kiroshi's mark geometry wherever upstream reads the shared wordmark path. See derivation/README.md.
import { KIROSHI_MARK_PATH, KIROSHI_MARK_SIZE } from "../kiroshi/host/brand";

export const T3_WORDMARK_VIEWBOX = {
  x: 0,
  y: 0,
  width: KIROSHI_MARK_SIZE,
  height: KIROSHI_MARK_SIZE,
} as const;

export const T3_WORDMARK_PATH = KIROSHI_MARK_PATH;
