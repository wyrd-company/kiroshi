// The team settings that a newer version of a plugin does not accept, with what the update makes of each:
// it goes, or an owner gives a value that the version accepts.
import { choice, h } from "./dom.js";
import { settingControl } from "./setting-controls.js";

const shown = (value) => (typeof value === "string" ? `“${value}”` : JSON.stringify(value));

/**
 * - `team` is the latest team settings, `schema` the new version's settings and `version` its number.
 * - `conflicts` are what it does not accept of them, as the Controller names them.
 * - `before` are the corrections made before the page read again. What was chosen in them stays.
 */
export function createCorrections({ pluginId, version, schema = { settings: {} }, team, conflicts, before }) {
  const { settings, ownerSettings = {} } = schema;
  const values = team.layer.plugins[pluginId]?.settings ?? {};
  const ownerValues = team.owner?.[pluginId] ?? {};
  const rows = new Map();
  const settingsList = h("div", {});
  const element = h("fieldset", {}, h("legend", {}, "Your team settings"), h("p", {}, `${version} does not accept some of them. Updating changes them for everyone:`), settingsList);

  /** What is not accepted: a value for everyone, a limit the team set, or one of an owner's other decisions. */
  function partOf({ code, setting, decision }) {
    if (decision) return decision;
    const isRefusedValue = code !== "invalid_schema" || (settings[setting]?.own && Object.hasOwn(values, setting) && !rows.has(`value ${setting}`));
    return isRefusedValue ? "value" : "limits";
  }

  const WORDS = {
    value: (setting) =>
      settings[setting]?.own
        ? { text: `You set it to ${shown(values[setting])} for everyone. In ${version} it belongs to each person, so your value is removed.` }
        : { text: `You set it to ${shown(values[setting])} for everyone, which ${version} does not accept.`, accepts: settings[setting], without: team.locked?.[pluginId]?.includes(setting) ? "Nobody gets a value from you, and people can choose their own." : "Nobody gets a value from you." },
    limits: () => ({ text: `The limits you set for it do not suit ${version}, so they are removed.` }),
    required: () => ({ text: `You ask each person to fill it in. In ${version} it is nothing that a person fills in, so nobody is asked for it any more.` }),
    locked: () => ({ text: `You keep people from changing it. In ${version} it belongs to each person, so each can change it.` }),
    owner: (setting) =>
      ownerSettings[setting]
        ? { text: `You set it to ${shown(ownerValues[setting])}, which ${version} does not accept.`, accepts: ownerSettings[setting], without: "The plugin goes on without it." }
        : { text: `You set it to ${shown(ownerValues[setting])}. ${version} does not have it any more, so your value is removed.` },
  };

  function makeRow(part, setting) {
    const { text, accepts, without } = WORDS[part](setting);
    const id = `correct-${part}-${setting}`;
    const problem = h("p", { class: "tone-error", role: "alert", id: `${id}-problem` });
    if (!accepts) return { part, setting, text, problem, element: h("div", {}, h("p", {}, text), problem), chosen: () => undefined, check: () => null };
    const title = accepts.title ?? setting;
    let value;
    const control = settingControl({ id: `${id}-value`, label: title, schema: accepts, by: `${id}-problem`, changed: (next) => ((value = next), problem.replaceChildren()) });
    const holder = h("div", { class: "nested", hidden: true }, h("label", { class: "visually-hidden", id: `${id}-value-label`, for: `${id}-value` }, title), control.element, problem);
    const pick = (isReplaced) => () => {
      holder.hidden = !isReplaced;
      problem.replaceChildren();
      if (isReplaced) control.input.focus();
    };
    return {
      part,
      setting,
      text,
      problem,
      hint: accepts.patternHint,
      element: h(
        "div",
        { role: "radiogroup", "aria-label": title },
        h("p", {}, text),
        choice("radio", { id: `${id}-drop`, name: id, checked: true, onchange: pick(false) }, "Remove it", without),
        choice("radio", { id: `${id}-replace`, name: id, onchange: pick(true) }, "Set another value", accepts.description ?? ""),
        holder,
      ),
      chosen: () => (holder.hidden ? undefined : { value }),
      check: () => (holder.hidden ? null : (control.check() ?? (value === undefined ? control.say("Set a value, or remove it.") : null))),
    };
  }

  function draw() {
    const bySetting = Map.groupBy(rows.values(), ({ setting }) => setting);
    const titleOf = (setting) => settings[setting]?.title ?? ownerSettings[setting]?.title ?? setting;
    settingsList.replaceChildren(...[...bySetting].map(([setting, parts]) => h("section", {}, h("h3", {}, titleOf(setting)), parts.map((row) => row.element))));
  }

  function add(refused, isRefusedAgain = () => {}) {
    for (const conflict of refused) {
      const part = partOf(conflict);
      const key = `${part} ${conflict.setting}`;
      if (rows.has(key)) {
        isRefusedAgain(rows.get(key));
        continue;
      }
      const [row, earlier] = [makeRow(part, conflict.setting), before?.rows.get(key)];
      rows.set(key, earlier?.text === row.text ? earlier : row);
    }
    draw();
  }
  add(conflicts);
  // A value that only the Controller's last answer refused is still there when nobody changed it since.
  for (const [key, row] of before?.rows ?? []) {
    if (!rows.has(key) && ["value", "owner"].includes(row.part) && makeRow(row.part, row.setting).text === row.text) rows.set(key, row);
  }
  draw();

  return {
    element,
    rows,
    /** The revision of the team settings that these corrections were made from. A request names it, so that what somebody saved since is not lost. */
    revision: team.revision,
    /** Shows what the Controller still does not accept after the corrections, such as a value that its pattern refuses. */
    refuse(refused) {
      for (const { problem } of rows.values()) problem.replaceChildren();
      add(refused, ({ problem, hint }) => problem.replaceChildren(`${version} does not accept this value. ${hint ?? "Set another one, or remove it."}`));
    },
    /** Says what is wrong with the values that an owner set, and answers the first input that is. */
    check: () => [...rows.values()].map((row) => row.check()).find(Boolean),
    /** The team settings with every correction, as the update publishes them. */
    base() {
      const next = structuredClone({ layer: team.layer, schemas: team.schemas, required: team.required, locked: team.locked, owner: team.owner });
      const changed = new Set(["layer"]);
      const without = (list, setting) => list.filter((key) => key !== setting);
      for (const { part, setting, chosen } of rows.values()) {
        const replacement = chosen();
        const holder = { value: () => next.layer.plugins[pluginId].settings, owner: () => next.owner[pluginId], limits: () => next.schemas[pluginId].settings }[part]?.();
        if (part === "required") next.required[pluginId].settings = without(next.required[pluginId].settings, setting);
        if (part === "locked" || (part === "value" && !replacement && next.locked?.[pluginId])) {
          next.locked[pluginId] = without(next.locked[pluginId], setting);
          changed.add("locked");
        }
        if (holder && replacement) holder[setting] = replacement.value;
        else if (holder) delete holder[setting];
        changed.add({ value: "layer", limits: "schemas" }[part] ?? part);
      }
      return Object.fromEntries([...changed].map((member) => [member, next[member]]));
    },
  };
}
