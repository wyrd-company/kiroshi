// What the plugin pages share: their addresses, and the parts that more than one of them shows.
import { h, icon } from "./dom.js";
import { ago, codeCanRead, counted, descriptionOf, nameOf, publisherOf, siteOf, sourceName, targetKey } from "./words.js";

export const HOME = "/controller";
export const ADD = "/controller/plugins/add";
/** Adds a package from a folder or another registry, which the entry of the history names. */
export const ADD_PACKAGE = `${ADD}/package`;
export const pluginAddress = (pluginId) => `/controller/plugins/${pluginId}`;
export const listedAddress = ({ source, packageName }) => `${ADD}/${source}/${packageName}`;

/** An ID the Controller accepts for a request. `crypto.randomUUID` is missing on a page served without TLS. */
export const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export function mark(plugin, large = false) {
  const attributes = { class: `mark${large ? " mark-large" : ""}`, "aria-hidden": "true" };
  const initial = () => h("span", attributes, [...nameOf(plugin)][0].toUpperCase());
  if (!plugin.icon) return initial();
  // SVG in an image cannot run scripts or fetch external resources. Never insert its markup into the page.
  return h("img", {
    ...attributes,
    alt: "",
    onerror: ({ currentTarget }) => currentTarget.replaceWith(initial()),
    src: `data:image/svg+xml,${encodeURIComponent(plugin.icon)}`,
  });
}
export const back = (href, label) => h("a", { class: "back", href }, icon("back"), label);
export function pluginHeading(plugin, ...rest) {
  const description = descriptionOf(plugin);
  return h("div", { class: "page-head plugin-head" }, mark(plugin, true), h("div", {}, h("h1", { id: "page-title", tabindex: "-1" }, nameOf(plugin)), description && h("p", {}, description), ...rest));
}

/**
 * Who published a package, what proves where its code comes from, and how old and how used it is. Nothing is
 * known of the proof when the package was not added from the list.
 */
export function by({ version, publishedAt, repository, weeklyDownloads, ...published }, { source = siteOf(published.source), isListed = true } = {}) {
  const publisher = publisherOf(published);
  return h(
    "p",
    { class: "by" },
    publisher && h("b", {}, publisher),
    repository
      ? h("span", {}, icon("success"), "Built from ", h("a", { href: repository, target: "_blank", rel: "noopener noreferrer" }, repository.replace(/^https:\/\/|\/$/gu, "")))
      : isListed && h("span", { class: "tone-warning" }, icon("warning"), "Nothing proves where its code comes from"),
    h("span", {}, source),
    h("span", {}, version, publishedAt && [", ", h("time", { datetime: publishedAt }, ago(publishedAt))]),
    weeklyDownloads !== undefined && h("span", {}, `${counted(weeklyDownloads, "download", "downloads")} a week`),
  );
}

/** The same of a staged package, also of one that no source lists. */
export const byStaged = ({ plugin, source }) => (source ? by(plugin, { source: sourceName(source), isListed: false }) : by(plugin));

/** What a plugin's code can read in the places its exposure names. */
export function codeWords(plugin, exposure, places) {
  const label = new Map(places.map(({ target }) => [targetKey(target), target]));
  return codeCanRead(plugin, exposure.map(({ target, reach }) => ({ target: label.get(targetKey(target)) ?? target, reach })));
}
