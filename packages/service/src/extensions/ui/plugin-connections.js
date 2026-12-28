// The outside services that a plugin calls. An owner enters where each one is and its credential, and saves
// it by itself: it is no team setting, and the page never gets a credential back.
import { ask, box, choice, h, icon } from "./dom.js";
import { notes } from "./notes.js";
import { same, small, textControl } from "./setting-controls.js";

const TEXT = { type: "string" };
const ADDRESS = { type: "string", format: "uri" };
const needed = (why) => (now) => (now?.trim() ? null : why);
const place = ({ mount, path, key }) => [h("code", {}, `${mount}/${path}`), key && [" with the key ", h("code", {}, key)]];

/** - `nameOf` gives what the plugin is called. The rest is what `createPluginPages` has for each of its pages. */
export function createConnections({ pluginId, nameOf, request, errorOf }) {
  const list = h("div", { class: "stack" });
  const element = h("section", { class: "panel", hidden: true }, h("h2", {}, "Connections"), h("p", { class: "muted" }, "Services that this plugin calls. Only owners see these."), list);
  /** The form of each connection, with the connection that it shows. */
  const forms = new Map();

  function show(connections) {
    const known = new Set(connections.map(({ name }) => name));
    for (const name of forms.keys()) if (!known.has(name)) forms.delete(name);
    for (const connection of connections) {
      const form = forms.get(connection.name);
      // What an owner is typing stays.
      if (!form?.isInUse() && !same(form?.connection, connection)) forms.set(connection.name, makeForm(connection));
    }
    const elements = [...forms.values()].map((form) => form.element);
    if (elements.some((form, index) => form !== list.children[index]) || elements.length !== list.children.length) list.replaceChildren(...elements);
    element.hidden = elements.length === 0;
  }

  function makeForm(connection, said = "") {
    const { name, title, url, credential, needsCredential, keepsCredential } = connection;
    const id = `connection-${name}`;
    const address = `plugins/${pluginId}/connections/${name}`;
    let isTouched = false;
    let isBusy = false;
    let secret = null;

    const problem = h("div", {});
    const status = h("span", { class: "muted", role: "status" }, said);
    const save = h("button", { type: "submit", class: "btn btn-primary", disabled: true }, "Save connection");
    function touch() {
      isTouched = true;
      save.disabled = false;
      status.replaceChildren();
    }

    const labelled = (key, label, hint, control) => h("div", { class: "setting setting-owner" }, h("div", {}, h(key ? "label" : "b", { class: "label", for: key && `${id}-${key}` }, label), h("span", { class: "hint", id: `${id}-${key ?? "secret"}-hint` }, hint)), control);
    const where = textControl({ id: `${id}-address`, schema: ADDRESS, value: url ?? undefined, by: `${id}-address-hint`, whyNot: (now) => (/^https?:\/\/[^\s/]/iu.test(now ?? "") ? null : "Enter the address of the service, such as https://issues.example.com."), changed: touch });

    /** The inputs for a credential: the secret itself, or where OpenBao holds it. `value` answers what they hold as the Controller takes it. */
    function enterSecret() {
      const field = (key, label, hint, whyNot, attributes) => {
        const control = textControl({ id: `${id}-${key}`, schema: TEXT, by: hint && `${id}-${key}-hint`, whyNot, attributes, changed: touch });
        return { ...control, element: h("div", {}, h("label", { for: `${id}-${key}` }, label), hint && h("span", { class: "hint", id: `${id}-${key}-hint` }, hint), control.element) };
      };
      const isVault = keepsCredential.kept === "vault";
      const secretField = field("credential", h("span", { class: "visually-hidden" }, `Credential for ${title}`), null, needed("Enter the credential."), { type: "password", autocomplete: "new-password" });
      const entered = () => ({ value: secretField.read().trim() });
      const forget = () => void (secretField.input.value = "");
      if (!isVault) return { element: secretField.element, forget, fields: () => [secretField], value: entered };
      const path = field("path", "Path", "Inside the mount, such as team/tracker.", needed("Enter the path of the secret."));
      const key = field("key", "Key", null, needed("Enter the key that has the credential."));
      const mount = field("mount", "Mount", `Leave it empty for ${keepsCredential.mount}.`);
      const typed = h("div", { class: "nested" }, secretField.element);
      const named = h("div", { class: "nested members" }, path.element, key.element, mount.element);
      named.hidden = true;
      const pick = (isNamed) => () => {
        named.hidden = !isNamed;
        typed.hidden = isNamed;
        touch();
      };
      return {
        element: h(
          "fieldset",
          {},
          h("legend", { class: "visually-hidden" }, `Credential for ${title}`),
          choice("radio", { id: `${id}-enter`, name: `${id}-way`, checked: true, onchange: pick(false) }, "Enter it here", ["Kiroshi keeps it in OpenBao at ", place(keepsCredential), "."]),
          typed,
          choice("radio", { id: `${id}-named`, name: `${id}-way`, onchange: pick(true) }, "Use one that is in OpenBao already", "Kiroshi reads it there and never changes it."),
          named,
        ),
        forget,
        fields: () => (named.hidden ? [secretField] : [path, key, mount]),
        value: () => (named.hidden ? entered() : { path: path.read().trim(), key: key.read().trim(), ...(mount.read()?.trim() && { mount: mount.read().trim() }) }),
      };
    }

    const holder = h("div", {});
    function drawSecret() {
      if (secret) {
        const keep = small("Keep the one in use", `for ${title}`, { onclick: () => ((secret = null), drawSecret(), document.getElementById(`${id}-replace`)?.focus()) });
        return holder.replaceChildren(secret.element, ...(credential ? [keep] : []));
      }
      const kept = credential.kept === "vault" ? ["Kept in OpenBao at ", place(credential), "."] : ["Kept by the Kiroshi Controller."];
      const replace = small("Replace it", `, the credential for ${title}`, {
        id: `${id}-replace`,
        onclick() {
          secret = enterSecret();
          drawSecret();
          secret.fields()[0].input.focus();
        },
      });
      return holder.replaceChildren(h("p", { class: "kept" }, icon("success"), h("span", {}, kept)), replace);
    }
    if (needsCredential) {
      if (credential === null) secret = enterSecret();
      drawSecret();
    }
    const secretHint = `Such as an access token. ${keepsCredential.kept === "vault" ? "" : "Kiroshi keeps it in a file that only its own account can read. "}Nobody can read it here again.`;
    const fields = h("fieldset", {}, labelled("address", "Address", `Where ${nameOf()} finds the service, such as https://issues.example.com.`, where.element), needsCredential && labelled(null, "Credential", secretHint, holder));

    function say(error) {
      // The Controller's messages about an address and a credential are written for the owner who entered it.
      if (error.reason === "malformed_request" || error.reason.startsWith("destination_")) return where.refuse(error.message).focus();
      problem.replaceChildren(error.reason === "unreachable" ? box("error", "Kiroshi does not answer", "Nothing was saved. Try again.") : box("error", "Nothing was saved", notes(error.message)));
      return save.focus();
    }

    /** Sends a change of the connection, and shows it as it is then. Answers the error, or undefined. */
    async function send(options, done) {
      isBusy = fields.disabled = true;
      const answer = await request(address, options);
      isBusy = fields.disabled = false;
      if (!answer.ok) return errorOf(answer);
      forms.set(name, makeForm(answer.body, done));
      show([...forms.values()].map((form) => form.connection));
      return undefined;
    }

    async function submit() {
      problem.replaceChildren();
      where.refuse(null);
      const wrong = [where, ...(secret?.fields() ?? [])].map((field) => field.check()).find(Boolean);
      if (wrong) return wrong.focus();
      save.disabled = true;
      const error = await send({ method: "PUT", body: { url: where.read(), ...(secret && { credential: secret.value() }) } }, `Saved. ${nameOf()} can call it now.`);
      save.disabled = false;
      return error ? say(error) : document.getElementById(`${id}-address`)?.focus();
    }

    const remove = () =>
      ask({
        title: `Remove the connection to ${title}?`,
        content: [h("p", {}, `${nameOf()} cannot call it until an owner enters it again.`), credential && h("p", {}, credential.kept === "vault" ? "Kiroshi deletes the credential in OpenBao if Kiroshi wrote it. One that you saved there yourself stays." : "Kiroshi deletes its credential.")].filter(Boolean),
        label: "Remove connection",
        danger: true,
        async act() {
          const error = await send({ method: "DELETE" }, "Removed.");
          return error && (error.reason === "unreachable" ? "Kiroshi does not answer. Nothing was removed." : notes(error.message));
        },
      });

    return {
      connection,
      forget: () => secret?.forget(),
      isInUse: () => isTouched || isBusy || (secret !== null && credential !== null),
      element: h(
        "form",
        { class: "connection", novalidate: true, "aria-labelledby": `${id}-title`, onsubmit: (event) => (event.preventDefault(), !save.disabled && void submit()) },
        h("h3", { id: `${id}-title` }, title),
        fields,
        problem,
        h("div", { class: "actions" }, save, (url !== null || credential !== null) && h("button", { type: "button", class: "btn btn-danger", id: `${id}-remove`, onclick: remove }, "Remove", h("span", { class: "visually-hidden" }, ` the connection to ${title}`)), status),
      ),
    };
  }

  return {
    element,
    /** Forgets each credential that was typed and not saved. The address stays. */
    leave() {
      for (const form of forms.values()) form.forget();
    },
    async read() {
      const answer = await request(`plugins/${pluginId}/connections`);
      if (answer.ok) show(answer.body.connections);
    },
  };
}
