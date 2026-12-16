// Kiroshi: GitHub shows the T3 Code app with a protected T3 Tools icon, so this build shows a
// neutral app glyph in its place. See derivation/README.md.
import { NeutralAppIcon } from "../kiroshi/host/identity";

export function T3AppIcon(props: { readonly className?: string }) {
  return <NeutralAppIcon {...props} />;
}
