// Kiroshi's identity in the stock web app: its mark, and a neutral glyph for another app's icon
// that Kiroshi may not reproduce. See derivation/README.md.
import type { SVGProps } from "react";

import { KIROSHI_MARK_SMALL, KIROSHI_PINK, markPath } from "./brand.ts";

const LETTER = markPath(...KIROSHI_MARK_SMALL.letter);
const SLASH = markPath(KIROSHI_MARK_SMALL.slash);

export interface KiroshiMarkProps extends SVGProps<SVGSVGElement> {
  /** Draws the logo in its colours, beside the name. Among other icons the mark has one colour, as they do. */
  readonly logo?: boolean;
}

export function KiroshiMark({ logo = false, ...props }: KiroshiMarkProps) {
  return (
    <svg {...props} viewBox={`0 0 ${KIROSHI_MARK_SMALL.size} ${KIROSHI_MARK_SMALL.size}`} xmlns="http://www.w3.org/2000/svg">
      <path d={LETTER} fill="currentColor" />
      <path d={SLASH} fill={logo ? KIROSHI_PINK : "currentColor"} />
    </svg>
  );
}

/** Stands in for the T3 Code GitHub App's icon, a protected T3 Tools mark. */
export function NeutralAppIcon(props: { readonly className?: string }) {
  return (
    <svg className={props.className} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden>
      <rect x="2" y="2" width="20" height="20" rx="5" fill="currentColor" opacity="0.15" />
      <rect x="6.5" y="6.5" width="4.5" height="4.5" rx="1" fill="currentColor" />
      <rect x="13" y="6.5" width="4.5" height="4.5" rx="1" fill="currentColor" />
      <rect x="6.5" y="13" width="4.5" height="4.5" rx="1" fill="currentColor" />
      <rect x="13" y="13" width="4.5" height="4.5" rx="1" fill="currentColor" />
    </svg>
  );
}
