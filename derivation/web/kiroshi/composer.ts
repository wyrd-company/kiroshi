import type {
  InsertComposerTextOptions,
  InsertComposerTextResult,
  ReadComposerTextOptions,
  ReadComposerTextResult,
  ThreadRef,
} from "../frontend-extensions/index.ts";

/** The members derivation/composer-changes.mjs adds to the stock composer's handle. */
export interface KiroshiComposerHandle {
  /** Why a plugin cannot use the composer now. Any thread matches when none is given. */
  refuses: (thread?: ThreadRef) => "no-composer" | "other-thread" | null;
  /** Inserts at the cursor and focuses. Returns whether the composer took the text. */
  insertTextAtCursor: (text: string) => boolean;
}

/** The stock handle's own member for the text the user is writing. */
interface ReadableComposer extends KiroshiComposerHandle {
  readSnapshot: () => { readonly value: string };
}

/** A space keeps inserted text apart from a word right after the cursor. */
export function withTrailingBoundary(text: string, next: string): string {
  return /[\p{L}\p{N}]/u.test(next) && !/\s$/.test(text) ? `${text} ` : text;
}

/** The `insertComposerText` host call, for the composer shown beside a contribution. */
export function insertComposerText(
  composer: KiroshiComposerHandle | null | undefined,
  text: string,
  options?: InsertComposerTextOptions,
): InsertComposerTextResult {
  if (typeof text !== "string" || text.length === 0) return { ok: false, reason: "empty-text" };
  const refusal = composer ? composer.refuses(options?.thread) : "no-composer";
  if (!composer || refusal !== null) return { ok: false, reason: refusal ?? "no-composer" };
  return composer.insertTextAtCursor(text) ? { ok: true } : { ok: false, reason: "not-accepting" };
}

/** The `readComposerText` host call, for the composer shown beside a contribution. */
export function readComposerText(
  composer: ReadableComposer | null | undefined,
  options?: ReadComposerTextOptions,
): ReadComposerTextResult {
  const refusal = composer ? composer.refuses(options?.thread) : "no-composer";
  if (!composer || refusal !== null) return { ok: false, reason: refusal ?? "no-composer" };
  return { ok: true, text: composer.readSnapshot().value };
}
