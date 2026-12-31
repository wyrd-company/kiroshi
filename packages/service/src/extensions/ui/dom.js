// Builds the elements of the plugin pages. Text only ever becomes text: nothing here parses HTML, because
// names and descriptions come from packages that anyone can publish.
const SVG = "http://www.w3.org/2000/svg";

/** An element with its attributes, listeners (`onclick`) and children. Absent and false ones are left out. */
export function h(tag, attributes = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith("on")) element.addEventListener(name.slice(2), value);
    else element.setAttribute(name, value === true ? "" : value);
  }
  element.append(...children.flat(Infinity).filter((child) => child !== undefined && child !== null && child !== false));
  return element;
}

const ICONS = {
  more: ["M5 12h.01", "M12 12h.01", "M19 12h.01"],
  add: ["M12 5v14", "M5 12h14"],
  added: ["M5 12.5l4.5 4.5L19 7.5"],
  back: ["M11 6l-6 6 6 6", "M5 12h14"],
  next: ["M9 6l6 6-6 6"],
  close: ["M6 6l12 12", "M18 6L6 18"],
  controller: ["M4 13h7v7H4z", "M13 13h7v7h-7z", "M13 4h7v7h-7z", "M11 13V6H4v7"],
  error: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 7.5v5.5", "M12 16.5v.01"],
  info: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 11.5V17", "M12 7.5v.01"],
  neutral: ["M12 4a8 8 0 1 1-7.4 5"],
  organization: ["M5 21V4h9v17", "M14 9h5v12", "M3 21h18", "M8.5 8h2", "M8.5 12h2", "M8.5 16h2"],
  npm: ["M12 3l8 4.5v9L12 21l-8-4.5v-9z", "M4 7.5l8 4.5 8-4.5", "M12 12v9"],
  remove: ["M5 12h14"],
  person: ["M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8z", "M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2"],
  search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "M16.2 16.2L21 21"],
  server: ["M4 4h16v7H4z", "M4 13h16v7H4z", "M7.5 7.5v.01", "M7.5 16.5v.01"],
  update: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 16V8", "M8.5 11.5L12 8l3.5 3.5"],
  success: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M8 12.2l2.8 2.8L16 9.5"],
  warning: ["M12 4L2.8 20h18.4z", "M12 10v4.5", "M12 17v.01"],
};

/** A decorative icon: what it stands for is always beside it in words. */
export function icon(name) {
  const svg = document.createElementNS(SVG, "svg");
  for (const [key, value] of Object.entries({ class: "icon", viewBox: "0 0 24 24", "aria-hidden": "true" })) svg.setAttribute(key, value);
  for (const d of ICONS[name]) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

export const tone = (kind, label, symbol = kind) => h("span", { class: `tone tone-${kind}` }, icon(symbol), label);

/** A message that stands out. `text` is a sentence, or a list of elements. */
export function box(kind, title, text, action = null, symbol = kind) {
  return h("div", { class: `box box-${kind}`, role: kind === "error" ? "alert" : "status" }, icon(symbol), h("div", { class: "box-words" }, h("strong", {}, title), Array.isArray(text) ? text : h("p", {}, text)), action);
}

/** The top of a page. Its heading takes the focus when the page opens. */
export const heading = (title, ...rest) => h("div", { class: "page-head" }, h("div", {}, h("h1", { id: "page-title", tabindex: "-1" }, title), ...rest));

export function choice(type, attributes, label, text) {
  return h("label", { class: "choice" }, h("input", { type, ...attributes }), h("span", {}, h("b", {}, label), text));
}

/**
 * Asks before something happens. `act` answers why it could not, or undefined when it is done and the page moved
 * on. `busy` is what the button says while it happens, and `dismiss` what the one that closes the dialog says.
 */
export function ask({ title, content, label, busy = label, dismiss = "Cancel", danger = false, startAtTitle = false, act }) {
  const problem = h("p", { class: "tone-error", role: "alert" });
  const cancel = h("button", { type: "button", class: "btn", autofocus: !startAtTitle, onclick: () => dialog.close() }, dismiss);
  const confirm = h("button", { type: "submit", class: danger ? "btn btn-danger" : "btn btn-primary" }, label);
  const contents = [h("h2", { id: "dialog-title", tabindex: startAtTitle ? "-1" : undefined, autofocus: startAtTitle }, title), ...content, problem];
  const form = h("form", {
    async onsubmit(event) {
      event.preventDefault();
      if (!label || confirm.disabled) return;
      confirm.disabled = cancel.disabled = true;
      confirm.replaceChildren(busy);
      problem.replaceChildren();
      const why = await act();
      if (why === undefined) return dialog.close();
      confirm.disabled = cancel.disabled = false;
      confirm.replaceChildren(label);
      problem.replaceChildren(...[why].flat());
    },
  }, startAtTitle ? h("div", { class: "dialog-content", tabindex: "0", role: "region", "aria-label": "Approval details" }, contents) : contents,
  h("div", { class: "dialog-actions" }, cancel, label && confirm));
  const opener = document.activeElement?.id;
  const dialog = h("dialog", { class: startAtTitle ? "dialog dialog-review" : "dialog", "aria-labelledby": "dialog-title", onclose, oncancel: (event) => cancel.disabled && event.preventDefault() }, form);
  function onclose() {
    dialog.remove();
    // The page may have drawn itself again meanwhile, without what opened this.
    (document.getElementById(opener) ?? document.getElementById("page-title"))?.focus();
  }
  document.body.append(dialog);
  dialog.showModal();
}

/** Shows what `codeCanRead` answers, or `nothing` when the code can read nothing by itself. */
export function readable({ sentences, details }, nothing = "Nothing beyond what is listed above.") {
  if (sentences.length === 0) return [h("p", {}, nothing)];
  return [sentences.map((sentence) => h("p", {}, sentence)), h("p", {}, "That includes:"), h("ul", { class: "plain" }, details.map((line) => h("li", {}, line)))].flat();
}
