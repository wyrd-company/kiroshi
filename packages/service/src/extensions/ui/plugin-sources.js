// Where the list of plugins comes from: npm, and the GitHub organizations that an owner adds. Each one stands
// above the list, with a dialog that adds an organization, one that gives it another token and one that removes it.
import { ask, h, icon } from "./dom.js";
import { notes } from "./notes.js";
import { keptAt, secretEntry } from "./secret-entry.js";
import { textControl } from "./setting-controls.js";
import { organizationOf } from "./words.js";

/** GitHub's page for a new token, with what Kiroshi needs chosen already. */
const NEW_TOKEN = "https://github.com/settings/tokens/new?scopes=read:packages&description=Kiroshi";
const NAME = /^[a-z0-9](?:-?[a-z0-9]){0,38}$/iu;

/** What an owner typed or pasted as an organization: its name, also from its address on GitHub. */
const named = (text = "") => text.trim().replace(/^https?:\/\/github\.com\/(?:orgs\/)?/iu, "").replace(/\/.*$/u, "").toLowerCase();

/** `changed` is called once the sources are others, or one has another token. The rest is what `createPluginPages` has for each of its pages. */
export function createSources({ request, errorOf, showToast, changed }) {
  /** The sources as the Controller last said, a `PluginSourceList`. */
  let known = null;
  const element = h("div", { class: "sources" });

  /** Why GitHub or OpenBao did not take what was entered. Nothing changed in each case. */
  function why(error, organization) {
    const sentences = {
      unreachable: "Kiroshi does not answer. Nothing was saved. Try again.",
      source_unreachable: "GitHub is not available right now. Nothing was saved. Try again.",
      source_refused: `GitHub knows no organization “${organization}”, or this token cannot read its packages. Check the name, and that the token is a classic one with the scope read:packages.`,
      unknown_source: `“${organization}” is no longer in the list. Add it again.`,
    };
    return sentences[error.reason] ?? notes(error.message);
  }

  /** Where OpenBao gets the token of an organization. */
  const placeOf = (organization) => `${known.keepsTokens.mount}/${known.keepsTokens.path}/${organization}`;

  function tokenEntry(at) {
    const { keepsTokens } = known;
    const hint = ["A classic token that can read packages. ", h("a", { href: NEW_TOKEN, target: "_blank", rel: "noopener noreferrer" }, "Create one on GitHub"), ".", keepsTokens.kept === "vault" ? "" : " Kiroshi keeps it in a file that only its own account can read.", " Nobody can read it here again."];
    return secretEntry({ id: "source", noun: "token", label: "GitHub token", hint, about: "GitHub token", keeps: keepsTokens, at });
  }

  /** Whether each input holds what it should. The first that does not says why, and gets the focus. */
  function isComplete(fields) {
    const wrong = fields.map((field) => field.check()).find(Boolean);
    wrong?.focus();
    return !wrong;
  }

  /** Sends what a dialog holds while its inputs wait, and shows the sources as they are then. Answers the error, or undefined. */
  async function send(fields, path, options, said) {
    fields.disabled = true;
    const answer = await request(path, options);
    fields.disabled = false;
    if (!answer.ok) return errorOf(answer);
    await read();
    showToast(said);
    changed();
    return undefined;
  }

  function add() {
    const place = h("code", {});
    const organization = textControl({
      id: "source-organization",
      schema: { type: "string" },
      whyNot: (now) => (NAME.test(named(now)) ? null : "Enter the name as it is in the organization's address on GitHub, such as acme-robotics."),
      attributes: { autofocus: true, autocapitalize: "none", placeholder: "acme-robotics" },
      changed: () => showPlace(),
    });
    const showPlace = () => place.replaceChildren(placeOf(named(organization.read()) || "…"));
    showPlace();
    const token = tokenEntry(place);
    const fields = h("fieldset", { class: "fields" }, h("div", {}, h("label", { for: "source-organization" }, "Organization"), organization.element), token.element);
    ask({
      title: "Add a GitHub organization",
      content: [h("p", {}, "Kiroshi lists the organization's plugins next to the ones from npm."), fields],
      label: "Add organization",
      busy: "Looking for plugins…",
      async act() {
        if (!isComplete([organization, ...token.fields()])) return [];
        const name = named(organization.read());
        const error = await send(fields, "plugin-sources", { method: "POST", body: { organization: name, token: token.value() } }, `${name} is added.`);
        if (error?.reason !== "source_exists") return error && why(error, name);
        organization.refuse("This organization is in the list already.").focus();
        return [];
      },
    });
  }

  function change({ source, token: kept }) {
    const organization = organizationOf(source);
    const token = tokenEntry(h("code", {}, placeOf(organization)));
    const fields = h("fieldset", { class: "fields" }, token.element);
    ask({
      title: `Another token for ${organization}`,
      content: [h("p", {}, keptAt(kept), " It stays in use until the other one works."), fields],
      label: "Save token",
      busy: "Trying the token…",
      async act() {
        if (!isComplete(token.fields())) return [];
        const error = await send(fields, `plugin-sources/${organization}`, { method: "PUT", body: { token: token.value() } }, `${organization} has another token.`);
        return error && why(error, organization);
      },
    });
  }

  function remove({ source, token }) {
    const organization = organizationOf(source);
    ask({
      title: `Remove ${organization}?`,
      content: [h("p", {}, "Its plugins leave the list. The ones you installed keep working and get no updates."), h("p", {}, token.kept === "vault" ? "Kiroshi deletes the token in OpenBao if Kiroshi wrote it. One that you saved there yourself stays." : "Kiroshi deletes its token.")],
      label: `Remove ${organization}`,
      danger: true,
      async act() {
        const error = await send({}, `plugin-sources/${organization}`, { method: "DELETE" }, `${organization} is removed.`);
        return error && (error.reason === "unreachable" ? "Kiroshi does not answer. Nothing was removed." : why(error, organization));
      },
    });
  }

  function draw() {
    const tag = (record) => {
      const organization = organizationOf(record.source);
      if (organization === undefined) return h("li", { class: "source" }, icon("npm"), "npm");
      return h(
        "li",
        { class: "source" },
        icon("organization"),
        organization,
        h("button", { type: "button", class: "btn-quiet", id: `token-${organization}`, onclick: () => change(record) }, "Token", h("span", { class: "visually-hidden" }, ` of ${organization}`)),
        h("button", { type: "button", class: "source-remove", id: `remove-${organization}`, "aria-label": `Remove ${organization}`, onclick: () => remove(record) }, icon("close")),
      );
    };
    const focused = document.activeElement?.id;
    element.replaceChildren(h("ul", { "aria-label": "Where plugins are listed from" }, known.sources.map(tag)), h("button", { type: "button", class: "btn btn-small", id: "add-source", onclick: add }, icon("add"), "Add GitHub organization"));
    if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  }

  async function read() {
    const answer = await request("plugin-sources");
    if (!answer.ok) return;
    known = answer.body;
    draw();
  }

  return {
    element,
    read,
    /** The source that lists a package by its full name: the organization of its scope, or npm. */
    sourceOf: (packageName) => known?.sources.map(({ source }) => source).find((source) => packageName.toLowerCase().startsWith(`@${organizationOf(source)}/`)) ?? "npm",
    /** Asks for another token for a source. */
    change(source) {
      const record = known?.sources.find((one) => one.source === source);
      if (record) change(record);
    },
  };
}
