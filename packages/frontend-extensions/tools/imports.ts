// Finds module references in TypeScript or JavaScript source by its syntax: static and
// type-only imports, re-exports, `import(…)` calls and type expressions, and `require(…)`,
// including calls whose specifier is computed.
// A small tokenizer skips comments, strings, template text and regular expressions, so text
// that only looks like an import is not one.

export type ImportKind = "import" | "type-import" | "side-effect" | "re-export" | "type-re-export" | "import-call" | "require";

export interface ModuleReference {
  /** Null when the specifier is computed: a template with substitutions or any other expression. */
  readonly specifier: string | null;
  readonly kind: ImportKind;
  /** 1-based line of the `import`, `export` or `require` token. */
  readonly line: number;
}

type Token =
  | { readonly type: "identifier"; readonly value: string; readonly line: number }
  | { readonly type: "string"; readonly value: string; readonly line: number }
  | { readonly type: "template"; readonly value: string; readonly line: number }
  | { readonly type: "punctuator"; readonly value: string; readonly line: number }
  | { readonly type: "number" | "regex"; readonly value: string; readonly line: number };

/** Keywords after which a `/` starts a regular expression rather than a division. */
const REGEX_AFTER = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "instanceof", "yield", "await"]);

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  // Each entry counts the open braces inside one template substitution.
  const templates: number[] = [];
  let line = 1;
  let index = 0;
  const length = source.length;

  const previousAllowsRegex = (): boolean => {
    const previous = tokens.at(-1);
    if (previous === undefined) return true;
    if (previous.type === "identifier") return REGEX_AFTER.has(previous.value);
    if (previous.type === "punctuator") return ![")", "]", "}"].includes(previous.value);
    return false;
  };

  const readTemplateText = (): void => {
    // `index` is just past a backtick or the `}` that closes a substitution.
    const start = line;
    let text = "";
    while (index < length) {
      const character = source[index] ?? "";
      if (character === "\\") {
        text += source.slice(index, index + 2);
        index += 2;
        continue;
      }
      if (character === "`") {
        index += 1;
        tokens.push({ type: "template", value: text, line: start });
        return;
      }
      if (character === "$" && source[index + 1] === "{") {
        index += 2;
        tokens.push({ type: "template", value: text, line: start });
        templates.push(0);
        return;
      }
      if (character === "\n") line += 1;
      text += character;
      index += 1;
    }
    tokens.push({ type: "template", value: text, line: start });
  };

  while (index < length) {
    const character = source[index] ?? "";
    const next = source[index + 1] ?? "";
    if (character === "\n") {
      line += 1;
      index += 1;
    } else if (/\s/.test(character)) {
      index += 1;
    } else if (character === "/" && next === "/") {
      while (index < length && source[index] !== "\n") index += 1;
    } else if (character === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? length : end + 2;
      for (let at = index; at < stop; at += 1) if (source[at] === "\n") line += 1;
      index = stop;
    } else if (character === "'" || character === '"') {
      const start = line;
      let value = "";
      index += 1;
      while (index < length && source[index] !== character && source[index] !== "\n") {
        if (source[index] === "\\") {
          value += source[index + 1] ?? "";
          index += 2;
        } else {
          value += source[index];
          index += 1;
        }
      }
      index += 1;
      tokens.push({ type: "string", value, line: start });
    } else if (character === "`") {
      index += 1;
      readTemplateText();
    } else if (character === "}" && templates.length > 0 && templates.at(-1) === 0) {
      templates.pop();
      index += 1;
      readTemplateText();
    } else if (character === "/" && previousAllowsRegex()) {
      const start = index;
      let inClass = false;
      index += 1;
      while (index < length && source[index] !== "\n") {
        const current = source[index];
        if (current === "\\") {
          index += 2;
          continue;
        }
        if (current === "[") inClass = true;
        else if (current === "]") inClass = false;
        else if (current === "/" && !inClass) break;
        index += 1;
      }
      index += 1;
      while (index < length && /[a-z]/i.test(source[index] ?? "")) index += 1;
      tokens.push({ type: "regex", value: source.slice(start, index), line });
    } else if (/[A-Za-z_$]/.test(character)) {
      const start = index;
      while (index < length && /[\w$]/.test(source[index] ?? "")) index += 1;
      tokens.push({ type: "identifier", value: source.slice(start, index), line });
    } else if (/[0-9]/.test(character)) {
      const start = index;
      while (index < length && /[\w.]/.test(source[index] ?? "")) index += 1;
      tokens.push({ type: "number", value: source.slice(start, index), line });
    } else {
      if (templates.length > 0) {
        if (character === "{") templates[templates.length - 1] = (templates.at(-1) ?? 0) + 1;
        else if (character === "}") templates[templates.length - 1] = (templates.at(-1) ?? 0) - 1;
      }
      tokens.push({ type: "punctuator", value: character, line });
      index += 1;
    }
  }
  return tokens;
}

const isPunctuator = (token: Token | undefined, value: string): boolean => token?.type === "punctuator" && token.value === value;
const isIdentifier = (token: Token | undefined, value: string): boolean => token?.type === "identifier" && token.value === value;

/**
 * The specifier of an `import(…)` or `require(…)` call whose `(` is at `open`. It is static only
 * when the argument is one string, or one template without substitutions, followed by `)` or by
 * the `,` before import options. Anything else is computed, and the result is null.
 */
function callSpecifier(tokens: readonly Token[], open: number): string | null {
  const argument = tokens[open + 1];
  const after = tokens[open + 2];
  const closes = isPunctuator(after, ")") || isPunctuator(after, ",");
  if (argument?.type === "string" && closes) return argument.value;
  // A template with substitutions splits into several template tokens around its expressions.
  if (argument?.type === "template" && closes) return argument.value;
  return null;
}

/** Every module reference in the source, in order. */
export function moduleReferences(source: string): ModuleReference[] {
  const tokens = tokenize(source);
  const found: ModuleReference[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.type !== "identifier") continue;
    const previous = tokens[index - 1];
    if (isPunctuator(previous, ".")) continue;
    const next = tokens[index + 1];

    if (token.value === "require" && isPunctuator(next, "(")) {
      found.push({ specifier: callSpecifier(tokens, index + 1), kind: "require", line: token.line });
      continue;
    }

    if (token.value === "import") {
      if (isPunctuator(next, ".")) continue; // import.meta
      if (isPunctuator(next, "(")) {
        found.push({ specifier: callSpecifier(tokens, index + 1), kind: "import-call", line: token.line });
        continue;
      }
      if (next?.type === "string") {
        found.push({ specifier: next.value, kind: "side-effect", line: token.line });
        continue;
      }
      const typeOnly = isIdentifier(next, "type") && !isIdentifier(tokens[index + 2], "from") && !isPunctuator(tokens[index + 2], ",") && !isPunctuator(tokens[index + 2], "=");
      for (let at = index + 1; at < tokens.length; at += 1) {
        const current = tokens[at];
        if (isPunctuator(current, ";")) break;
        if (isIdentifier(current, "from") && tokens[at + 1]?.type === "string") {
          found.push({ specifier: tokens[at + 1]?.value ?? "", kind: typeOnly ? "type-import" : "import", line: token.line });
          index = at + 1;
          break;
        }
        if (isPunctuator(current, "=") && isIdentifier(tokens[at + 1], "require")) break; // import x = require("…"), found as require
      }
      continue;
    }

    if (token.value === "export") {
      let at = index + 1;
      const typeOnly = isIdentifier(tokens[at], "type");
      if (typeOnly) at += 1;
      if (isPunctuator(tokens[at], "*")) {
        at += 1;
        if (isIdentifier(tokens[at], "as")) at += 2;
      } else if (isPunctuator(tokens[at], "{")) {
        let depth = 0;
        for (; at < tokens.length; at += 1) {
          if (isPunctuator(tokens[at], "{")) depth += 1;
          else if (isPunctuator(tokens[at], "}")) {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        at += 1;
      } else {
        continue;
      }
      if (isIdentifier(tokens[at], "from") && tokens[at + 1]?.type === "string") {
        found.push({ specifier: tokens[at + 1]?.value ?? "", kind: typeOnly ? "type-re-export" : "re-export", line: token.line });
        index = at + 1;
      }
    }
  }
  return found;
}

/** Identifiers, string literal values and template text, for name checks that ignore comments. */
export function namesAndText(source: string): string[] {
  return tokenize(source)
    .filter((token) => token.type === "identifier" || token.type === "string" || token.type === "template")
    .map((token) => token.value);
}
