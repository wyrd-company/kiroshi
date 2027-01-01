// Team settings travel together. A file cannot change its own publication metadata or the revision it replaces.
import { choiceLabel } from "./choice-label.js";
import { linesOf } from "./setting-controls.js";
import { ask, h, icon } from "./dom.js";
import { menu } from "./placement.js";
import { nameOf } from "./words.js";

const fields = ({ layer, schemas, required, locked, owner }) => ({ layer, schemas, required: required ?? {}, locked: locked ?? {}, owner: owner ?? {} });
const print = (value) => value === undefined ? "Not set" : typeof value === "boolean" ? (value ? "On" : "Off") : JSON.stringify(value);

/** The same comparison appears before an import and in Activity. Lists and structured settings replace as a whole. */
function comparison(previous, next, plugins) {
  const lines = [];
  const add = (title, a, b, choices) => {
    if (print(a) === print(b)) return;
    const say = (value) => (choices?.includes(value) ? choiceLabel(value, choices) : print(value));
    lines.push(h("div", { class: "setting-change" }, h("strong", {}, title), h("div", {}, h("del", {}, say(a)), " → ", h("ins", {}, say(b)))));
  };
  const titleOf = (id) => nameOf(plugins.find(({ pluginId }) => pluginId === id) ?? { pluginId: id });
  const keys = (a, b) => new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  const before = fields(previous);
  const after = fields(next);
  for (const id of keys(before.layer.plugins, after.layer.plugins)) {
    const plugin = plugins.find(({ pluginId }) => pluginId === id);
    const title = titleOf(id);
    const a = before.layer.plugins[id];
    const b = after.layer.plugins[id];
    add(`${title}, on by default`, a?.enabled, b?.enabled);
    for (const key of keys(a?.settings, b?.settings)) {
      const rules = plugin?.configuration?.settings?.[key];
      add(`${title}, ${rules?.title ?? key}`, a?.settings?.[key], b?.settings?.[key], rules?.enum);
    }
  }
  add("Team settings name", before.layer.name, after.layer.name);
  // A 0.6.1 file can still list setup choices. Publication keeps only which plugins are required.
  for (const id of keys(before.required, after.required)) {
    add(`${titleOf(id)}, Required`, Object.hasOwn(before.required, id), Object.hasOwn(after.required, id));
  }
  for (const [key, label] of [["schemas", "Rules"], ["locked", "Same for everyone"], ["owner", "Only for owners"]]) {
    for (const id of keys(before[key], after[key])) {
      const a = before[key][id];
      const b = after[key][id];
      if (key === "locked" && !a?.length && !b?.length) continue;
      add(`${titleOf(id)}, ${label}`, a, b);
    }
  }
  return lines;
}

function failure(answer) {
  if (answer.status === 409) return "Someone saved other settings. Close this and review the changes again.";
  return (answer.body?.error?.conflicts ?? answer.body?.conflicts)?.map(({ message }) => message).join(" ") || answer.body?.error?.message || "Kiroshi could not check the file. Try again.";
}

async function publish(request, latest, next, summary, showToast) {
  const answer = await request("configuration/base", { method: "POST", body: { ...fields(next), expectedRevision: latest.revision, summary } });
  if (!answer.ok) return failure(answer);
  showToast("Saved team settings.");
}

export function teamMenu({ configuration, request, plugins, showToast }) {
  function download() {
    const { user, base } = configuration();
    const values = fields(base.latest);
    if (!user.owner) delete values.owner;
    const file = new Blob([JSON.stringify(values, null, 2)], { type: "application/json" });
    const href = URL.createObjectURL(file);
    h("a", { href, download: "kiroshi-team-settings.json" }).click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  }
  function upload() {
    const input = h("input", { type: "file", id: "team-file", accept: ".json,application/json" });
    ask({
      title: "Import team settings",
      content: [h("label", { for: "team-file" }, "Team settings file"), input],
      label: "Review changes",
      async act() {
        const file = input.files[0];
        if (!file) return "Choose a JSON file exported from Plugins.";
        const latest = configuration().base.latest;
        let next;
        try {
          const value = JSON.parse(await file.text());
          if (!value.layer?.plugins || !value.schemas) return "Choose a file exported from Plugins.";
          next = fields({ ...latest, ...value });
        } catch {
          return "Kiroshi could not read that file. Choose a JSON file exported from Plugins.";
        }
        const check = await request("configuration/preview", { method: "POST", body: { kind: "base", ...next } });
        if (!check.ok || !check.body.valid) return failure(check);
        const changes = comparison(latest, next, plugins);
        if (!changes.length) return "Everyone already has these settings.";
        ask({ title: "Change settings for everyone?", content: changes, label: "Change for everyone",
          act: () => publish(request, latest, next, "Imported team settings", showToast) });
      },
    });
  }
  const items = [["Export team settings", download]];
  if (configuration().user.owner) items.push(["Import team settings…", upload]);
  return menu("team-settings", "Team settings", items);
}

export function historyDetails(revision, configuration, plugins, request, showToast) {
  const content = h("div", {});
  async function load() {
    const answer = await request(`controller/team-settings/${revision}`);
    if (!answer.ok) return content.replaceChildren(h("button", { class: "btn", type: "button", onclick: load }, "Could not load changes. Try again"));
    const { before, after } = answer.body;
    const latest = configuration().base.latest;
    const changes = comparison(before, after, plugins);
    const restore = comparison(latest, before, plugins);
    content.replaceChildren(...changes);
    if (restore.length) content.append(h("button", { type: "button", class: "btn", onclick: () => ask({
      title: "Restore earlier team settings?",
      content: [h("p", {}, "This restores all team settings from before this change, including settings changed since then. Installed plugins and versions stay as they are."), ...restore],
      label: "Restore for everyone",
      act: () => publish(request, latest, before, "Restored earlier team settings", showToast),
    }) }, "Go back to before this change"));
  }
  return { content, load };
}

export function sourceButton(configuration, pluginId, key, title, part, rules) {
  const label = `Where the value of ${title} comes from`;
  return h("button", { type: "button", class: "info-button", id: `source-${part}-${key}`, "aria-label": label, title: label, onclick() {
    const { base, effective, session } = configuration();
    const plugin = effective.plugins[pluginId];
    const source = plugin?.provenance.settings[key];
    const personal = source?.layerKind === "personal";
    const owner = part === "owner";
    const value = owner ? base.latest.owner?.[pluginId]?.[key] : base.latest.layer.plugins[pluginId]?.settings?.[key];
    const applied = plugin?.settings[key];
    const display = (setting) => rules.enum || rules.items?.enum || rules.items?.properties ? linesOf(rules, setting).join(" · ") || print(setting) : print(setting);
    const origin = personal ? `Your settings in “${source.layerName}”` : "Team settings";
    ask({
      title, dismiss: "Close",
      content: [h("p", {}, value === undefined ? "The team has no saved value." : `${owner ? "Only for owners" : "Team setting"} · ${display(value)}`),
        ...(!owner && (personal || print(applied) !== print(value) || session.rolledBack) ? [h("p", {}, `${origin} · ${display(applied)} for you.${session.rolledBack ? " Your settings conflict with a newer team change." : ""}`)] : []),
        base.latest.publishedBy && h("p", { class: "muted" }, `${base.latest.publishedBy.name || base.latest.publishedBy.email || base.latest.publishedBy.subject} last saved team settings on ${new Date(base.latest.publishedAt).toLocaleDateString()}.`),
        h("a", { href: "/controller/activity" }, "Earlier values")],
    });
  } }, icon("info"));
}
