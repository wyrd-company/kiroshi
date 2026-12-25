import type {
  InsertComposerTextOptions,
  InsertComposerTextResult,
  ThreadRef,
} from "../frontend-extensions/index.ts";

/** The member derivation/composer-changes.mjs adds to the stock composer's handle. */
export interface KiroshiComposerHandle {
  /** Inserts at the cursor and focuses, or says why not. Any thread matches when none is given. */
  insertTextAtCursor: (text: string, thread?: ThreadRef) => "no-composer" | "other-thread" | "not-accepting" | null;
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
  if (!composer) return { ok: false, reason: "no-composer" };
  const refusal = composer.insertTextAtCursor(text, options?.thread);
  return refusal === null ? { ok: true } : { ok: false, reason: refusal };
}
