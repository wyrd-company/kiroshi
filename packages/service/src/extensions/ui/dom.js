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
  add: ["M12 5v14", "M5 12h14"],
  added: ["M5 12.5l4.5 4.5L19 7.5"],
  back: ["M11 6l-6 6 6 6", "M5 12h14"],
  controller: ["M4 13h7v7H4z", "M13 13h7v7h-7z", "M13 4h7v7h-7z", "M11 13V6H4v7"],
  error: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 7.5v5.5", "M12 16.5v.01"],
  info: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z", "M12 11.5V17", "M12 7.5v.01"],
  neutral: ["M12 4a8 8 0 1 1-7.4 5"],
  npm: ["M12 3l8 4.5v9L12 21l-8-4.5v-9z", "M4 7.5l8 4.5 8-4.5", "M12 12v9"],
  search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z", "M16.2 16.2L21 21"],
  server: ["M4 4h16v7H4z", "M4 13h16v7H4z", "M7.5 7.5v.01", "M7.5 16.5v.01"],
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
