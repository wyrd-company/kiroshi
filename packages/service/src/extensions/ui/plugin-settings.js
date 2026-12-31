import { sourceButton } from "./team-settings.js";
// The view where an owner sets a plugin's values for everyone: what only owners see, what people start with and
// whether they can change it. It saves everything that changed as one new version of the team settings.
import { createConnections } from "./plugin-connections.js";
import { box, h } from "./dom.js";
import { HOME, pluginAddress } from "./pieces.js";
import { hintOf, isMany, isWide, linesOf, same, settingControl, small, UNREADABLE } from "./setting-controls.js";
import { listed, nameOf } from "./words.js";

/** What the plugin's rules between two settings ask for, unless the plugin says it in its own words. */
const RULES = {
  in_list: ({ listSetting }, title) => `Choose one that is in “${title(listSetting)}”.`,
  lte: ({ limitSetting }, title) => `Enter no more than “${title(limitSetting)}”.`,
  forbid_when: ({ whenSetting }, title) => `This value cannot be used with the one of “${title(whenSetting)}”.`,
};

/** What a setting takes, without the words about it. */
const takes = ({ title: _title, description: _description, ...rules }) => JSON.stringify(rules);

/** `installed` gives the plugin as the Controller last said. The rest is what `createPluginPages` has for each of its pages. */
export function createSettings({ pluginId, installed, configuration, request, errorOf }) {
  /** The team settings that the form shows, and what the plugin says about each setting. */
  let team = null;
  let schema = null;
  /** The schema that the form was laid out for. */
  let laidOut = null;
  const rows = new Map();
  let isSaving = false;
  let hasRead = false;

  const connections = createConnections({ pluginId, nameOf: () => nameOf(installed()), request, errorOf });
  const fields = h("fieldset", { class: "stack" });
  const own = h("section", { class: "panel" });
  const problem = h("div", {});
  const status = h("span", { class: "muted", role: "status" });
  const save = h("button", { type: "submit", id: "save-settings", class: "btn btn-primary" }, "Save");
  const discard = h("button", { type: "button", id: "discard-settings", class: "btn", onclick: discardAll }, "Discard changes");
  const bar = h("div", { class: "actions" }, save, discard, status);
  const form = h("form", { class: "stack", novalidate: true, onsubmit: (event) => (event.preventDefault(), !save.disabled && void submit()) }, fields, own, problem, bar);
  const nothing = h("section", { class: "panel" });
  const element = h("div", { class: "stack" }, connections.element, nothing, form);

  const valueOf = (part, key) => {
    const values = (part === "owner" ? team.owner?.[pluginId] : team.layer.plugins[pluginId]?.settings) ?? {};
    return Object.hasOwn(values, key) ? values[key] : undefined;
  };
  const isLocked = (part, key) => part === "team" && team.locked?.[pluginId]?.includes(key) === true;
  const changed = () => [...rows.values()].filter((row) => row.isChanged());

  function makeRow(part, key, rules) {
    const id = `${part}-${key}`;
    const title = rules.title ?? key;
    const hint = hintOf(rules);
    let saved = { value: valueOf(part, key), locked: isLocked(part, key) };
    let now = { ...saved };
    let control;
    const holder = h("div", {});
    const state = h("p", { class: "setting-state muted" });
    const note = h("div", { class: "setting-note", role: "status" });
    const ruleNote = h("div", { class: "setting-note", role: "status" });
    /** What became of the setting while this owner was changing it: it takes something else now, or it is gone. */
    let became = null;
    const lockProblem = h("p", { class: "problem tone-error", id: `${id}-lock-problem`, role: "alert" });
    const lock = h("select", { id: `${id}-lock`, "aria-describedby": `${id}-lock-problem`, onchange: () => ((now.locked = lock.value === "no"), changedHere()) }, h("option", { value: "yes" }, "Yes"), h("option", { value: "no" }, "No, same for all"));

    const isChanged = () => !same(now.value, saved.value) || now.locked !== saved.locked;

    function draw() {
      const { value } = now;
      const isEmpty = isMany(rules) && typeof value === "object" && Object.keys(value).length === 0;
      const said = [isMany(rules) && value === undefined && "Not set", isEmpty && "Empty", isChanged() && "Not saved yet"].filter(Boolean).join(" · ");
      state.replaceChildren(...[said, isMany(rules) && value !== undefined && small("Clear", title, { class: "btn-quiet", onclick: () => set(undefined) })].filter(Boolean));
      lock.value = now.locked ? "no" : "yes";
      if (same(now.value, saved.value)) note.replaceChildren();
    }

    /** Shows what another owner set while this one was changing the same setting. */
    function drawNewer() {
      const lines = saved.value === undefined ? [] : linesOf(rules, saved.value);
      const words = lines.length === 1 ? `Another owner changed this to “${lines[0]}” meanwhile.` : `Another owner ${saved.value === undefined ? "removed this value" : "changed this"} meanwhile${lines.length > 0 ? " to:" : "."}`;
      note.replaceChildren(h("p", {}, words), ...(lines.length > 1 ? [h("ul", { class: "plain" }, lines.map((line) => h("li", {}, line)))] : []), small(saved.value === undefined ? "Remove it here too" : "Use it", `for ${title}`, { onclick: () => (set(saved.value), layOut(), document.getElementById(id)?.focus()) }));
    }

    /** Whether this change keeps people from a value that nobody has. */
    const lacksValue = () => now.locked && now.value === undefined && isChanged();
    const sayLack = () => lockProblem.replaceChildren("Set a value too. Without one, nobody has any.");

    function changedHere() {
      draw();
      if (lacksValue()) sayLack();
      else lockProblem.replaceChildren();
      drawBar();
    }

    /** Makes the control anew for another value. */
    function show(value) {
      now.value = value;
      control = settingControl({ id, label: title, schema: rules, value, by: hint && `${id}-hint`, changed: (next) => ((now.value = next), changedHere()) });
      holder.replaceChildren(control.element);
    }
    function set(value) {
      show(value);
      changedHere();
      control.input.focus();
    }

    function discard() {
      show(saved.value);
      now.locked = saved.locked;
      lockProblem.replaceChildren();
      draw();
    }

    show(saved.value);
    draw();
    const name = control.isGroup ? h("b", { class: "label", id: `${id}-label` }, title) : h("label", { for: id, id: `${id}-label` }, title);
    const lockLabel = h("label", { for: `${id}-lock` }, "Can people change it?", h("span", { class: "visually-hidden" }, ` ${title}`));
    return {
      part,
      key,
      title,
      rules,
      isChanged,
      element: h(
        "div",
        { class: `setting${part === "owner" ? " setting-owner" : ""}${isWide(rules) ? " setting-wide" : ""}` },
        h("div", {}, name, hint && h("span", { class: "hint", id: `${id}-hint` }, hint)),
        h("div", { class: "setting-value" },
          h("div", { class: "setting-input" }, holder, sourceButton(configuration, pluginId, key, title, part, rules)),
          state, note, ruleNote),
        part === "team" && h("div", { class: "setting-lock" }, lockLabel, lock, lockProblem),
      ),
      now: () => now,
      /** Takes what the team settings hold now. What the owner changed here stays, with the newer value beside it. */
      take() {
        const before = saved;
        saved = { value: valueOf(part, key), locked: isLocked(part, key) };
        if (now.locked === before.locked) now.locked = saved.locked;
        if (!same(before.value, saved.value)) {
          if (same(now.value, before.value)) show(saved.value);
          else drawNewer();
        }
        draw();
      },
      discard,
      /** Keeps what the owner is changing beside what the plugin says of the setting now, or undefined when it has none of the name. */
      follow(next) {
        const is = !next ? "gone" : takes(next) === takes(rules) ? null : "changed";
        if (is === became) return;
        became = is;
        if (is === null) return void ruleNote.replaceChildren();
        const drop = small("Drop my change", `of ${title}`, { onclick: () => (discard(), layOut(), drawBar(), document.getElementById(document.getElementById(id) ? id : "page-title").focus()) });
        ruleNote.replaceChildren(h("p", {}, is === "gone" ? "You cannot set this any more, so your change cannot be saved." : "What this setting takes has changed meanwhile. Your change is still here."), drop);
      },
      /** Says what is wrong, and answers the first input that is. */
      check() {
        if (became === "gone") return control.refuse("Drop this change to save the others.");
        // What the row knows of the setting is out of date then, and the Controller says what is wrong.
        const wrong = became === "changed" && now.value !== UNREADABLE ? null : control.check();
        return wrong ?? (lacksValue() ? (sayLack(), lock) : null);
      },
      refuse: (why) => control.refuse(why),
    };
  }

  /** Shows the newest team settings, unless the form knows newer ones already. */
  function take({ base: { latest }, schemas } = configuration()) {
    if (isSaving || latest.revision < team?.revision) return;
    team = latest;
    schema = schemas[pluginId] ?? { settings: {} };
    for (const row of rows.values()) row.take();
    layOut();
    drawBar();
  }

  /** Lays out a row for each setting. One that the owner is changing stays as it is, whatever became of the setting. */
  function layOut() {
    const before = new Map(rows);
    rows.clear();
    const owned = Object.entries(schema.ownerSettings ?? {}).map(([key, rules]) => ["owner", key, rules]);
    const everyone = Object.entries(schema.settings).filter(([, rules]) => !rules.own).map(([key, rules]) => ["team", key, rules]);
    for (const [part, key, rules] of [...owned, ...everyone]) {
      const row = before.get(`${part} ${key}`);
      const stays = row && (row.isChanged() || same(row.rules, rules));
      rows.set(`${part} ${key}`, stays ? row : makeRow(part, key, rules));
      if (stays) row.follow(rules);
    }
    for (const [name, row] of before) {
      if (rows.has(name) || !row.isChanged()) continue;
      rows.set(name, row);
      row.follow();
    }
    if (same(laidOut, schema) && rows.size === before.size && [...rows].every(([name, row]) => before.get(name) === row)) return;
    laidOut = schema;
    const focused = document.activeElement;
    const elementsOf = (part) => [...rows.values()].filter((row) => row.part === part).map((row) => row.element);
    const [ownerRows, teamRows] = [elementsOf("owner"), elementsOf("team")];
    const columns = h("div", { class: "setting setting-head", "aria-hidden": "true" }, ["Setting", "Value", "Can people change it?"].map((text) => h("span", {}, text)));
    fields.replaceChildren(
      ...(ownerRows.length > 0 ? [h("section", { class: "panel" }, h("h2", {}, "Only for owners"), h("p", { class: "muted" }, "People never see these."), ownerRows)] : []),
      ...(teamRows.length > 0 ? [h("section", { class: "panel" }, h("h2", {}, "For everyone"), columns, teamRows)] : []),
    );
    // A row that stays had to be put in again, which takes the focus from its input.
    if (document.activeElement !== focused) focused?.focus({ preventScroll: true });
    const personal = Object.entries(schema.settings).filter(([, rules]) => rules.own);
    own.replaceChildren(h("h2", {}, "Each person's own"), h("p", {}, `${listed(personal.map(([key, { title }]) => title ?? key))}. Each person fills these in for themselves, in T3 Code under Settings, Plugins. `, h("a", { href: `${pluginAddress(pluginId)}/people` }, "See who is ready"), "."));
    own.hidden = personal.length === 0;
    bar.hidden = fields.hidden = rows.size === 0;
    form.hidden = rows.size === 0 && personal.length === 0;
  }

  function drawBar() {
    const isDirty = changed().length > 0;
    save.disabled = !isDirty;
    discard.hidden = !isDirty;
    if (isDirty) status.replaceChildren();
    nothing.hidden = !hasRead || !form.hidden || !connections.element.hidden;
  }

  function discardAll() {
    for (const row of rows.values()) row.discard();
    layOut();
    problem.replaceChildren();
    drawBar();
    document.getElementById("page-title")?.focus({ preventScroll: true });
  }

  /** The team settings with every change of this form. What did not change is as it was read, or is left out and stays. */
  function publication() {
    const rowsChanged = changed();
    const values = { ...team.layer.plugins[pluginId]?.settings };
    const owned = { ...team.owner?.[pluginId] };
    const locked = new Set(team.locked?.[pluginId]);
    for (const { part, key, now } of rowsChanged) {
      const { value, locked: isKept } = now();
      const holder = part === "owner" ? owned : values;
      if (value === undefined) delete holder[key];
      else holder[key] = value;
      if (part === "owner") continue;
      if (isKept) locked.add(key);
      else locked.delete(key);
    }
    const touches = (part) => rowsChanged.some((row) => row.part === part);
    const { plugins } = team.layer;
    return {
      expectedRevision: team.revision,
      summary: `Changed the settings of ${pluginId}`,
      layer: touches("team") ? { ...team.layer, plugins: { ...plugins, [pluginId]: { enabled: plugins[pluginId]?.enabled ?? false, settings: values } } } : team.layer,
      ...(touches("team") && { locked: { ...team.locked, [pluginId]: [...locked] } }),
      ...(touches("owner") && { owner: { ...team.owner, [pluginId]: owned } }),
    };
  }

  /** What the Controller did not accept about a setting. */
  function wordsOf({ code, setting, relatedSetting, message }) {
    const rule = code === "constraint_violation" && schema.constraints?.find((one) => one.setting === setting && [one.listSetting, one.limitSetting, one.whenSetting].includes(relatedSetting) && [undefined, message].includes(one.message));
    if (rule) return rule.message ?? RULES[rule.kind](rule, (key) => schema.settings[key]?.title ?? key);
    const inside = / (?:of|in) (?:owner )?setting "[^"]*" on "[^"]*"(?: from layer "[^"]*")?/u;
    return inside.test(message) ? message.replace(inside, "") : message.replace(/^.* on "[^"]*"(?: from layer "[^"]*")? /u, "This value ");
  }

  /** Says at each setting everything that the Controller did not accept. Answers the first input that is wrong, and what concerns no setting here. */
  function refuse(conflicts) {
    const refused = Map.groupBy(conflicts, ({ pluginId: of, decision, setting }) => (of === pluginId ? rows.get(`${decision === "owner" ? "owner" : "team"} ${setting}`) : undefined));
    const others = refused.get(undefined) ?? [];
    const inputs = [...rows.values()].flatMap((row) => (refused.has(row) ? [row.refuse(refused.get(row).map(wordsOf).join(" "))] : []));
    return [inputs[0] ?? null, [...new Set(others.map((conflict) => conflict.pluginId ?? pluginId))]];
  }

  async function submit() {
    problem.replaceChildren();
    for (const row of rows.values()) row.refuse(null);
    const wrong = changed().map((row) => row.check()).find(Boolean);
    if (wrong) return wrong.focus();
    const focused = document.activeElement;
    isSaving = fields.disabled = save.disabled = discard.disabled = true;
    save.replaceChildren("Saving…");
    const answer = await request("configuration/base", { method: "POST", body: publication() });
    const error = answer.ok ? null : errorOf(answer);
    const isOutdated = error?.code === "revision_conflict";
    const newest = isOutdated ? await request("configuration") : answer;
    isSaving = fields.disabled = discard.disabled = false;
    save.replaceChildren("Save");
    if (answer.ok) take(answer.body.configuration);
    else if (isOutdated && newest.ok) take(newest.body);
    drawBar();
    // Nothing is left to save also when the answer to an earlier try was lost, or another owner chose the same.
    if (answer.ok || changed().length === 0) {
      status.replaceChildren("Saved. It applies to everyone now.");
      return focused?.focus();
    }
    const [first, others] = refuse(error.conflicts?.filter(({ code }) => code !== "revision_conflict") ?? []);
    problem.replaceChildren(why(error, isOutdated && newest.ok, first !== null, others));
    return (first ?? save).focus();
  }

  function why({ reason }, isOutdated, isMarked, others) {
    if (isOutdated) return box("warning", "Another owner saved first", "Your changes are still here and not saved yet. The other settings show what is newest. Look at them, then save again.");
    if (others.length > 0) return box("error", "Nothing was saved", [h("p", {}, `Some team settings of ${listed(others)} are not accepted any more. `, h("a", { href: HOME }, "Correct them in Plugins"), ", then save again.")]);
    if (isMarked) return box("error", "Nothing was saved", "Correct what is marked above, then save again.");
    return reason === "unreachable" ? box("error", "Kiroshi does not answer", "Your changes are still here. Save again.") : box("error", "Nothing was saved", "Kiroshi did not take this. Your changes are still here. Save again.");
  }

  return {
    element,
    /** Forgets a credential that was typed and not saved, once the owner looks at another page. */
    leave: connections.leave,
    async read() {
      await connections.read();
      hasRead = true;
    },
    /** Shows what is known now, around what the owner is changing. */
    draw() {
      nothing.replaceChildren(h("p", {}, `${nameOf(installed())} has no settings.`));
      take();
    },
  };
}
