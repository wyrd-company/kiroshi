// The owner's choices for who uses a plugin, and each person's progress with the saved requirement.
import { box, choice, h, tone } from "./dom.js";
import { hintOf } from "./setting-controls.js";
import { accessText, counted, listed } from "./words.js";

export const USES = {
  on: ["On for everyone", "It starts working for each person once they allow it. They can turn it off."],
  required: ["Required", "Nobody can turn it off. People are asked to set it up when they open T3 Code."],
  off: ["People turn it on", "It shows in everyone's list, turned off."],
};

export function useChoices(chosen, change) {
  const inputs = new Map();
  const element = h("fieldset", {}, h("legend", {}, "Who uses it"), Object.entries(USES).map(([use, [label, text]]) => {
    const row = choice("radio", { id: `use-${use}`, name: "use", checked: chosen === use, onchange: () => change(use) }, label, text);
    inputs.set(use, row.children[0]);
    return row;
  }));
  return { element, select: (use) => { inputs.get(use).checked = true; } };
}

export function createPeople({ pluginId, configuration, request, errorOf }) {
  let team;
  let schema;
  let saved;
  let draft;
  let people = null;
  let failed = false;
  let readNumber = 0;
  let reading = false;
  let saving = false;
  let message = "";
  const checks = new Map();

  const use = useChoices("on", (next) => { draft.use = next; edited(); });
  const settings = h("fieldset", { class: "people-choices" });
  const reminder = choice("radio", { id: "setup-remind", name: "setup", onchange: () => { draft.first = false; edited(); } }, "Remind them", "They can keep working. The reminder stays until they finish.");
  const first = choice("radio", { id: "setup-first", name: "setup", onchange: () => { draft.first = true; edited(); } }, "Put it before everything else", h("span", {},
    "T3 Code shows only the sign-in and the setup until they finish, even in the middle of their work. What was running goes on beneath it.",
    h("span", { class: "muted" }, "Only T3 Code with Kiroshi shows this screen. The bundled frontend, the mobile app and other clients never show it."),
  ));
  const level = h("fieldset", { class: "people-choices" }, h("legend", {}, "Until someone has finished"), reminder, first);
  const status = h("span", { id: "people-save-status", class: "muted", role: "status", tabindex: "-1" });
  const newerChoices = h("div", {});
  const problem = h("div", {});
  const save = h("button", { type: "submit", id: "save-people", class: "btn btn-primary" }, "Save");
  const controls = h("fieldset", { "aria-label": "Plugin use and setup" }, use.element, settings, level);
  const form = h("form", {
    class: "panel",
    onsubmit(event) {
      event.preventDefault();
      if (!save.disabled) void submit();
    },
  }, controls, newerChoices, problem, h("div", { class: "actions form-actions" }, save, status));
  const roster = h("div", {});
  const element = h("div", { class: "stack" }, form, h("section", { class: "panel" }, h("h2", {}, "People"), roster));

  const titleOf = (key) => schema?.settings[key]?.title ?? key;
  const required = ({ use, first, keys }) => use === "required" ? { settings: [...checks.keys()].filter((key) => keys.has(key)), first } : undefined;
  const sameRequirement = (a, b) => a?.first === b?.first && a?.settings.length === b?.settings.length && (a?.settings.every((key) => b.settings.includes(key)) ?? true);
  const changed = () => draft.use !== saved.use || !sameRequirement(required(draft), team.required?.[pluginId]);

  /** Keep only the parts the owner edited. The rest follow the latest team settings. */
  function take({ base: { latest }, schemas } = configuration()) {
    if (saving || latest.revision < team?.revision) return;
    const before = saved;
    const previousRequirement = team?.required?.[pluginId];
    const hadEdits = draft && changed();
    team = latest;
    const nextSchema = schemas[pluginId];
    if (JSON.stringify(schema) !== JSON.stringify(nextSchema)) {
      schema = nextSchema;
      layOut();
    }
    const requirement = latest.required?.[pluginId];
    saved = {
      use: requirement ? "required" : latest.layer.plugins[pluginId]?.enabled ? "on" : "off",
      first: requirement?.first ?? false,
      keys: new Set(requirement?.settings ?? schema?.suggestedRequired),
    };
    if (!hadEdits) {
      draft = { ...saved, keys: new Set(saved.keys) };
    } else if (before.use === saved.use) {
      if (draft.first === before.first) draft.first = saved.first;
      for (const key of checks.keys()) {
        if (draft.keys.has(key) !== before.keys.has(key)) continue;
        if (saved.keys.has(key)) draft.keys.add(key);
        else draft.keys.delete(key);
      }
    }
    // Changing use also changes which choices the form can show. Keep the draft together across that change.
    if (before && (before.use !== saved.use || !sameRequirement(previousRequirement, requirement))) {
      message = "";
      if (changed()) showNewerChoices();
      else if (hadEdits) message = "These choices already apply to everyone.";
    }
  }

  function layOut() {
    checks.clear();
    const rows = Object.entries(schema?.settings ?? {}).filter(([, rules]) => rules.own).map(([key, rules]) => {
      const row = choice("checkbox", {
        id: `require-${key}`,
        onchange({ currentTarget }) {
          if (currentTarget.checked) draft.keys.add(key);
          else draft.keys.delete(key);
          edited();
        },
      }, titleOf(key), [rules.suggest && "Suggested from their sign-in.", hintOf(rules)].filter(Boolean).join(" "));
      checks.set(key, row.children[0]);
      return row;
    });
    settings.replaceChildren(h("legend", {}, "What each person must fill in"), h("p", { class: "muted" }, "The rest stays optional."), ...rows);
  }

  function edited() {
    message = "";
    problem.replaceChildren();
    drawForm();
  }

  function drawForm() {
    const next = draft.use === "required";
    use.select(draft.use);
    settings.hidden = !next || checks.size === 0;
    level.hidden = !next;
    reminder.children[0].checked = !draft.first;
    first.children[0].checked = draft.first;
    for (const [key, input] of checks) input.checked = draft.keys.has(key);
    const unsaved = changed();
    if (!unsaved) newerChoices.replaceChildren();
    save.disabled = saving || !unsaved;
    if (!unsaved || !next || !people || failed) {
      status.textContent = message || (unsaved ? "Not saved yet." : "");
      return;
    }
    const askedFor = required(draft).settings;
    const asked = people.filter(({ unset, missing }) => missing.access.length > 0 || askedFor.some((key) => unset.includes(key))).length;
    const total = people.length;
    if (asked === 0) status.textContent = "Everyone already has what they need.";
    else if (total === 1) status.textContent = "1 person will be asked to set it up.";
    else status.textContent = `${asked} of ${counted(total, "person", "people")} will be asked to set it up.`;
  }

  const nameOf = ({ name, email, subject }) => name || email || subject;

  function drawPeople() {
    const waiting = saved.use === "required";
    const row = ({ user, enabled, finished, missing }) => {
      const name = nameOf(user);
      let state;
      if (waiting) state = finished ? tone("success", "Finished") : tone("warning", "Needs setup");
      else if (!enabled) state = tone("neutral", "Turned off");
      else state = missing.access.length > 0 ? tone("warning", "Hasn't allowed it yet") : tone("success", "Using it");
      return h("tr", {},
        h("td", {}, name, user.userId === configuration().user.userId && " (you)", user.email && user.email !== name && h("span", { class: "muted" }, user.email)),
        h("td", {}, state,
          waiting && missing.settings.length > 0 && h("span", { class: "muted" }, `Still needs to fill in ${listed(missing.settings.map(titleOf))}.`),
          (waiting || enabled) && missing.access.length > 0 && h("span", { class: "muted" }, `Still needs to allow ${listed(missing.access.map((access) => accessText(access, pluginId)))}.`),
        ),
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
    failed = !answer.ok;
    if (fresh) people = fresh;
    return fresh;
  }

  async function refreshPeople({ quiet = false } = {}) {
    if (quiet && (reading || saving || !people?.length || document.activeElement?.id === "retry-people")) return;
    const fresh = await read({ quiet });
    if (quiet && !fresh) return;
    drawForm();
    drawPeople();
  }

  function describe({ use, first, keys }) {
    if (use !== "required") return `${USES[use][0]}.`;
    const names = [...keys].map(titleOf);
    return `Required. ${names.length > 0 ? `Asks for ${listed(names)}. ` : "No settings required. "}${first ? "Setup comes first." : "People are reminded."}`;
  }

  function showNewerChoices() {
    newerChoices.replaceChildren(box("warning", "Another owner saved first", [
      h("p", {}, "Your changes are still here and not saved yet. Look at the current choices, then save again."),
      h("p", {}, h("strong", {}, "In force now."), " ", describe(saved)),
    ]));
  }

  function afterSaving(fresh) {
    const waiting = saved.use === "required" ? (fresh ?? []).filter(({ finished }) => !finished) : [];
    if (waiting.length === 0) return "Saved. It applies to everyone now.";
    const names = listed(waiting.map(({ user }) => nameOf(user)));
    if (saved.first) return `Saved. ${names} ${waiting.length === 1 ? "sees" : "see"} the setup now, or when they open T3 Code.`;
    return `Saved. ${names} will be asked when they open T3 Code.`;
  }

  async function submit() {
    const next = required(draft);
    const { layer, revision, required: requirements } = team;
    const previous = layer.plugins[pluginId];
    const enabled = draft.use !== "off";
    const nextLayer = enabled === (previous?.enabled ?? false) ? layer : { ...layer, plugins: { ...layer.plugins, [pluginId]: { ...previous, enabled } } };
    const body = { expectedRevision: revision, summary: `Changed who uses ${pluginId}`, layer: nextLayer };
    if (!sameRequirement(next, requirements?.[pluginId])) {
      body.required = { ...requirements };
      if (next) body.required[pluginId] = next;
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
    saving = controls.disabled = false;
    save.textContent = "Save";
    if (answer.ok) {
      draft = undefined;
      take(answer.body.configuration);
    } else if (newest?.ok) take(newest.body);
    take();

    // The answer can be lost after the Controller has already saved these choices.
    const confirmed = answer.ok || (!changed() && (newest?.ok || team.revision > revision));
    if (confirmed) message = afterSaving(null);
    else if (conflict && newest?.ok) showNewerChoices();
    else problem.replaceChildren(box("error", lost && !newest?.ok ? "Could not confirm your save" : "Could not save your choices", "Your changes are still here. Try saving again."));
    drawForm();

    if (restoreFocus && form.isConnected && (document.activeElement === document.body || document.activeElement === focused)) {
      const target = (focused === save && save.disabled) || !focused.isConnected ? status : focused;
      target.focus({ preventScroll: true });
    }
    if (confirmed || newest?.ok) {
      const savedUse = saved.use;
      const savedRequirement = team.required?.[pluginId];
      const fresh = await read();
      if (confirmed && !changed() && savedUse === saved.use && sameRequirement(savedRequirement, team.required?.[pluginId])) {
        message = afterSaving(fresh);
      }
      drawForm();
      drawPeople();
    }
  }

  return {
    element,
    read,
    refreshPeople,
    draw() {
      take();
      drawForm();
      drawPeople();
    },
  };
}
