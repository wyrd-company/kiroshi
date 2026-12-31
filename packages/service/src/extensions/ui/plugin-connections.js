// The outside services that a plugin calls. An owner enters where each one is and its credential, and saves
// it by itself: it is no team setting, and the page never gets a credential back.
import { ask, box, h, icon } from "./dom.js";
import { notes } from "./notes.js";
import { keptAt, secretEntry } from "./secret-entry.js";
import { same, small, textControl } from "./setting-controls.js";

const ADDRESS = { type: "string", format: "uri" };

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
    const notice = [
      connection.signed && "Kiroshi signs each call. The service learns who uses this plugin, including their name and sign-in ID.",
      connection.personOnly && "Only calls started by a person are allowed.",
      connection.controllerOnly && "Calls must stay on the Controller from start to finish.",
    ].filter(Boolean).join(" ");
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

    const enterSecret = () => secretEntry({ id, noun: "credential", label: h("span", { class: "visually-hidden" }, `Credential for ${title}`), about: `Credential for ${title}`, keeps: keepsCredential, changed: touch });

    const holder = h("div", {});
    function drawSecret() {
      if (secret) {
        const keep = small("Keep the one in use", `for ${title}`, { onclick: () => ((secret = null), drawSecret(), document.getElementById(`${id}-replace`)?.focus()) });
        return holder.replaceChildren(secret.element, ...(credential ? [keep] : []));
      }
      const replace = small("Replace it", `, the credential for ${title}`, {
        id: `${id}-replace`,
        onclick() {
          secret = enterSecret();
          drawSecret();
          secret.fields()[0].input.focus();
        },
      });
      return holder.replaceChildren(h("p", { class: "kept" }, icon("success"), h("span", {}, keptAt(credential))), replace);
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
        notice && h("p", { class: "muted" }, notice),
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
