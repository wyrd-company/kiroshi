// The inputs for a secret that an owner enters: the secret itself, or where OpenBao holds it already. The page
// never gets a secret back, and says how each is kept.
import { choice, h } from "./dom.js";
import { textControl } from "./setting-controls.js";

const TEXT = { type: "string" };
const needed = (why) => (now) => (now?.trim() ? null : why);
const place = ({ mount, path, key }) => [h("code", {}, `${mount}/${path}`), key && [" with the key ", h("code", {}, key)]];

/** How a secret is kept, a `StoredSecret`, in words. */
export const keptAt = (secret) => (secret.kept === "vault" ? ["Kept in OpenBao at ", place(secret), "."] : ["Kept by the Kiroshi Controller."]);

/**
 * - `noun` is what the secret is, such as `credential`, `label` and `hint` stand over its input and `about` names the group.
 * - `keeps` is where the Controller keeps it, a `SecretDestination`. `at` is the place in OpenBao when the page knows it better.
 * - `value` answers what the inputs hold as the Controller takes it, and `forget` empties the secret.
 */
export function secretEntry({ id, noun, label, hint = null, about, keeps, at = keeps.kept === "vault" && place(keeps), changed = () => {} }) {
  const field = (key, name, hint, whyNot, attributes) => {
    const control = textControl({ id: `${id}-${key}`, schema: TEXT, by: hint && `${id}-${key}-hint`, whyNot, attributes, changed });
    return { ...control, element: h("div", {}, h("label", { for: `${id}-${key}` }, name), hint && h("span", { class: "hint", id: `${id}-${key}-hint` }, hint), control.element) };
  };
  const secretField = field(noun, label, hint, needed(`Enter the ${noun}.`), { type: "password", autocomplete: "new-password" });
  const entered = () => ({ value: secretField.read().trim() });
  const forget = () => void (secretField.input.value = "");
  if (keeps.kept !== "vault") return { element: secretField.element, forget, fields: () => [secretField], value: entered };
  const path = field("path", "Path", "Inside the mount, such as team/tracker.", needed("Enter the path of the secret."));
  const key = field("key", "Key", null, needed(`Enter the key that has the ${noun}.`));
  const mount = field("mount", "Mount", `Leave it empty for ${keeps.mount}.`);
  const typed = h("div", { class: "nested" }, secretField.element);
  const named = h("div", { class: "nested members" }, path.element, key.element, mount.element);
  named.hidden = true;
  const pick = (isNamed) => () => {
    named.hidden = !isNamed;
    typed.hidden = isNamed;
    changed();
  };
  return {
    element: h(
      "fieldset",
      {},
      h("legend", { class: "visually-hidden" }, about),
      choice("radio", { id: `${id}-enter`, name: `${id}-way`, checked: true, onchange: pick(false) }, "Enter it here", ["Kiroshi keeps it in OpenBao at ", at, "."]),
      typed,
      choice("radio", { id: `${id}-named`, name: `${id}-way`, onchange: pick(true) }, "Use one that is in OpenBao already", "Kiroshi reads it there and never changes it."),
      named,
    ),
    forget,
    fields: () => (named.hidden ? [secretField] : [path, key, mount]),
    value: () => (named.hidden ? entered() : { path: path.read().trim(), key: key.read().trim(), ...(mount.read()?.trim() && { mount: mount.read().trim() }) }),
  };
}
