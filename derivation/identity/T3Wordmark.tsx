// Kiroshi: the T3 wordmark is a protected T3 Tools mark, so this build draws Kiroshi's mark in its
// place. The stock name stays, so every stock import keeps working. See derivation/README.md.
import { KiroshiMark, type KiroshiMarkProps } from "../kiroshi/host/identity";

export function T3Wordmark(props: KiroshiMarkProps) {
  return <KiroshiMark {...props} />;
}
