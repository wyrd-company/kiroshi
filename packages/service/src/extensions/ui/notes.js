// Draws the notes of a version, which its author wrote in Markdown: headings, lists, paragraphs, code and
// links to the web. Anything else stays the text it is, and nothing becomes HTML.
import { h } from "./dom.js";

const INLINE = /`([^`\n]{1,500})`|\*\*([^*\n]{1,500})\*\*|\[([^\]\n]{1,500})\]\((https:\/\/[^\s()]{1,500})\)/gu;

function inline(text) {
  const parts = [];
  let end = 0;
  for (const { 0: whole, 1: code, 2: strong, 3: label, 4: href, index } of text.matchAll(INLINE)) {
    parts.push(text.slice(end, index), code ? h("code", {}, code) : strong ? h("b", {}, strong) : h("a", { href, target: "_blank", rel: "noopener noreferrer" }, label));
    end = index + whole.length;
  }
  return [...parts, text.slice(end)];
}

/** The elements of a version's notes. `heading` is the element of their headings. */
export function notes(markdown, heading = "h3") {
  const elements = [];
  /** The lines of the paragraph, the item or the code that the next line may go on with. */
  let open = null;
  let list = null;
  const close = () => {
    if (open) open.element.append(...(open.code ? [open.lines.join("\n")] : inline(open.lines.join(" "))));
    open = null;
  };
  for (const line of markdown.split("\n")) {
    const fence = /^\s*```/u.test(line);
    if (open?.code) {
      if (fence) close();
      else open.lines.push(line);
      continue;
    }
    const title = /^#{1,6}\s+(.+)$/u.exec(line)?.[1];
    const item = /^\s*(?:[-*+]|\d+\.)\s+(.+)$/u.exec(line)?.[1];
    if (line.trim() === "" || title || item || fence) close();
    if (title || fence) list = null;
    if (title) elements.push(h(heading, {}, inline(title)));
    else if (fence) {
      const code = h("code", {});
      elements.push(h("pre", {}, code));
      open = { element: code, lines: [], code: true };
    } else if (item) {
      if (list === null) elements.push((list = h("ul", {})));
      const element = h("li", {});
      list.append(element);
      open = { element, lines: [item] };
    } else if (line.trim() !== "") {
      if (open === null) {
        list = null;
        elements.push(h("p", {}));
        open = { element: elements.at(-1), lines: [] };
      }
      open.lines.push(line.trim());
    }
  }
  close();
  return elements;
}
