// The owner's choices for who uses a plugin, and each person's progress with the saved requirement.
import { box, choice, h, tone } from "./dom.js";

export const USES = {
  required: ["Required", "On for everyone, and nobody can turn it off. When it needs setting up, people do that before they can use Kiroshi."],
  on: ["On by default", "On for everyone, and each person can turn it off."],
  off: ["Optional", "Off until a person turns it on."],
};

export function useChoices(chosen, change) {
  const inputs = new Map();
  const element = h("fieldset", { class: "plugin-use" }, h("legend", {}, "Who uses it"), Object.entries(USES).map(([use, [label, text]]) => {
    const row = choice("radio", { id: `use-${use}`, name: "use", checked: chosen === use, onchange: () => change(use) }, label, text);
    inputs.set(use, row.children[0]);
    return row;
  }));
  return { element, select: (use) => { inputs.get(use).checked = true; } };
}

export function createPeople({ pluginId, configuration, request, errorOf, installed, readInstalled }) {
  let team;
  let saved;
  let draft;
  let people = null;
  let failed = false;
  let readNumber = 0;
  let reading = false;
  let saving = false;
  let message = "";
  const use = useChoices("off", (next) => {
    draft = next;
    message = "";
    problem.replaceChildren();
    drawForm();
  });
  const status = h("span", { id: "people-save-status", class: "muted", role: "status", tabindex: "-1" });
  const newerChoices = h("div", {});
  const problem = h("div", {});
  const save = h("button", { type: "submit", id: "save-people", class: "btn btn-primary" }, "Save");
  const controls = use.element;
  const form = h("form", {
    class: "panel",
    onsubmit(event) {
      event.preventDefault();
      if (!save.disabled) void submit();
    },
  }, controls, newerChoices, problem, h("div", { class: "actions form-actions" }, save, status));
  const roster = h("div", {});
  const progress = h("section", { class: "panel" }, h("h2", {}, "People"), roster);

  /** The installed plugin says how it is offered. The team revision protects the owner's edit. */
  function take({ base: { latest } } = configuration()) {
    const current = installed()?.use;
    if (saving || !current || latest.revision < team?.revision) return;
    team = latest;
    if (saved === current) return;
    const edited = draft !== saved;
    saved = current;
    if (!edited) draft = saved;
    message = edited && draft === saved ? "These choices already apply to everyone." : "";
    if (draft !== saved) showNewerChoices();
  }

  function drawForm() {
    use.select(draft);
    const unsaved = draft !== saved;
    if (!unsaved) newerChoices.replaceChildren();
    save.hidden = !unsaved;
    save.disabled = saving || !unsaved;
    status.textContent = message || (unsaved ? "Not saved yet." : "");
  }

  const nameOf = ({ name, email, subject }) => name || email || subject;

  function drawPeople() {
    const waiting = saved === "required" && installed()?.tellsSetup;
    const row = ({ user, enabled, finished }) => {
      const name = nameOf(user);
      let state;
      if (waiting) state = finished ? tone("success", "Finished") : tone("warning", "Needs setup");
      else if (!enabled) state = tone("neutral", "Turned off");
      else state = tone("success", "Using it");
      return h("tr", {},
        h("td", {}, name, user.userId === configuration().user.userId && " (you)", user.email && user.email !== name && h("span", { class: "muted" }, user.email)),
        h("td", {}, state),
      );
    };

    roster.replaceChildren(...[
      failed && box("error", "Could not load people's progress", people ? "The table may be out of date." : "Try reading the table again.", h("button", { type: "button", id: "retry-people", class: "btn", onclick: () => void refreshPeople() }, "Try again")),
      people === null && !failed && h("p", { class: "muted", role: "status" }, "Loading people…"),
      people?.length === 0 && h("p", {}, "People appear here once they have signed in to Kiroshi."),
      people?.length > 0 && h("table", { class: "versions plugin-people", "aria-label": "People" },
        h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Person"), h("th", { scope: "col" }, waiting ? "Set up" : "State"))),
        h("tbody", {}, people.map(row)),
      ),
    ].filter(Boolean));
  }

  async function read({ quiet = false } = {}) {
    const number = ++readNumber;
    reading = true;
    const answer = await request(`plugins/${encodeURIComponent(pluginId)}/people`);
    const fresh = answer.ok ? answer.body.people : null;
    if (number !== readNumber) return quiet ? null : fresh;
    reading = false;
    if (quiet && (!fresh || document.activeElement?.id === "retry-people")) return null;
    // Keep the selected text and live status intact on an unchanged background read.
    if (quiet && !failed && JSON.stringify(fresh) === JSON.stringify(people)) return null;
    failed = !answer.ok;
    if (fresh) people = fresh;
    return fresh;
  }

  async function refreshPeople({ quiet = false } = {}) {
    if (quiet && (reading || saving || !people?.length || document.activeElement?.id === "retry-people")) return;
    const fresh = await read({ quiet });
    if (quiet && !fresh) return;
    drawPeople();
  }

  function showNewerChoices() {
    newerChoices.replaceChildren(box("warning", "Another owner saved first", [
      h("p", {}, "Your changes are still here and not saved yet. Look at the current choices, then save again."),
      h("p", {}, h("strong", {}, "In force now."), " ", `${USES[saved][0]}.`),
    ]));
  }

  async function submit() {
    const { layer, revision, required: requirements } = team;
    const previous = layer.plugins[pluginId];
    const enabled = draft !== "off";
    const nextLayer = enabled === (previous?.enabled ?? false) ? layer : { ...layer, plugins: { ...layer.plugins, [pluginId]: { ...previous, enabled } } };
    const body = { expectedRevision: revision, summary: `Changed who uses ${pluginId}`, layer: nextLayer };
    if (draft === "required" || saved === "required") {
      body.required = { ...requirements };
      if (draft === "required") body.required[pluginId] = { settings: [], first: true };
      else delete body.required[pluginId];
    }

    const focused = document.activeElement;
    const restoreFocus = form.isConnected && form.contains(focused);
    saving = controls.disabled = true;
    save.disabled = true;
    save.textContent = "Saving…";
    problem.replaceChildren();
    const answer = await request("configuration/base", { method: "POST", body });
    const error = answer.ok ? null : errorOf(answer);
    const conflict = error?.code === "revision_conflict";
    const lost = error?.reason === "unreachable" || answer.status >= 500;
    const newest = conflict || lost ? await request("configuration") : null;
    if (answer.ok || newest?.ok) await readInstalled();
    saving = controls.disabled = false;
    save.textContent = "Save";
    if (answer.ok) {
      saved = draft;
      team = answer.body.configuration.base.latest;
    } else {
      if (newest?.ok) take(newest.body);
      take();
    }

    // A lost response can still be confirmed by reading the saved choice.
    const confirmed = answer.ok || (draft === saved && (newest?.ok || team.revision > revision));
    if (confirmed) message = "Saved. It applies to everyone now.";
    else if (conflict && newest?.ok) showNewerChoices();
    else problem.replaceChildren(box("error", lost && !newest?.ok ? "Could not confirm your save" : "Could not save your choices", "Your changes are still here. Try saving again."));
    drawForm();

    if (restoreFocus && form.isConnected && (document.activeElement === document.body || document.activeElement === focused)) {
      const target = (focused === save && save.disabled) || !focused.isConnected ? status : focused;
      target.focus({ preventScroll: true });
    }
    if (confirmed || newest?.ok) await refreshPeople();
  }

  return {
    form,
    progress,
    read,
    refreshPeople,
    draw() {
      take();
      drawForm();
      drawPeople();
    },
  };
}
