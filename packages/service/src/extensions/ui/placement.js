// Controls shared by the Servers page and an installed plugin's places.
import { ask, choice, h, icon, readable } from "./dom.js";
import { codeCanRead, listed, nameOf, placeName } from "./words.js";

export function menu(id, label, items) {
  const options = h("div", { class: "options" }, items.map(([name, act]) =>
    h("button", { type: "button", onclick: () => { details.open = false; trigger.focus(); act(); } }, name)));
  const trigger = h("summary", { id, title: label, "aria-label": label }, icon("more"));
  const details = h("details", {
    class: "more",
    onkeydown(event) {
      if (event.key === "Escape") { details.open = false; trigger.focus(); }
    },
    onfocusout(event) {
      if (!details.contains(event.relatedTarget)) details.open = false;
    },
  }, trigger, options);
  return details;
}

export function exposureList(exposure, installed) {
  return h("ul", { class: "plain exposure-list" }, exposure.map(({ pluginId, version, target, reach }) => {
    const plugin = installed.plugins.find((item) => item.pluginId === pluginId);
    const label = installed.servers?.find(({ agentId }) => agentId === target.agentId)?.name;
    const place = { ...target, label };
    return h("li", {}, h("strong", {}, `${plugin ? nameOf(plugin) : pluginId} ${version} on ${placeName(place)}`),
      readable(codeCanRead({ hasFrontend: plugin?.hasFrontend, ...(target.kind === "controller" && { controllerReach: reach }) }, [{ target: place, reach }]), "Its code can read only what the plugin declares."));
  }));
}

/** A change to a group can start several plugins. Ask about exactly the places the Controller returned. */
export async function applyChange(change, request, installed, refresh, refusal) {
  const send = (confirm) => request("v1/changes", { method: "POST", body: { change, confirm } });
  async function finish(answer) {
    if (!answer.ok || answer.body.outcome === "confirmation_required") {
      if (refusal) return refusal(answer);
      return answer.body?.error?.reason === "stale_confirmation" ? "The places changed. Close this and review them again." : answer.body?.error?.message ?? "Kiroshi did not confirm the change. Try again.";
    }
    await refresh();
  }
  const answer = await send();
  if (answer.body?.outcome !== "confirmation_required") return finish(answer);
  const { exposure } = answer.body;
  ask({
    title: "Run these plugins here?",
    content: [exposureList(exposure, installed)],
    label: "Save and run",
    act: async () => finish(await send(exposure)),
  });
}

const selectorName = (selector, servers) => {
  if (selector.kind === "tag") return `Every server in “${selector.tag}”`;
  if (selector.kind === "everywhere") return "Everywhere it can run";
  return servers.find(({ agentId }) => agentId === selector.agentId)?.name ?? placeName(selector);
};

/** Existing owner rules can run this plugin independently of the choices on its page. */
export function sharedRules(pluginId, installed, request, refresh) {
  const { policies, bindings, servers = [], plugins } = installed;
  const shared = policies.filter(({ managedFor }) => !managedFor);
  if (!shared.length) return;
  const send = (change) => applyChange(change, request, installed, refresh);
  function rule({ name, plugins: ids }) {
    const bound = bindings.filter(({ policy }) => policy === name);
    const title = (item) => selectorName(item.selector, servers);
    const edit = () => {
      const picks = plugins.map((plugin) => {
        const item = choice("checkbox", { checked: ids.includes(plugin.pluginId) }, nameOf(plugin));
        return { item, id: plugin.pluginId };
      });
      ask({
        title: `Plugins in “${name}”`,
        content: [h("p", {}, bound.length ? `These plugins run on ${listed(bound.map(title))}.` : "Choose where these plugins run after saving."), ...picks.map(({ item }) => item)],
        label: "Save",
        act: () => send({ kind: "policy.put", policy: name, plugins: picks.filter(({ item }) => item.querySelector("input").checked).map(({ id }) => id) }),
      });
    };
    const choose = () => {
      const choices = [{ kind: "everywhere" }, { kind: "controller" }, ...servers.map(({ agentId }) => ({ kind: "agent", agentId })),
        ...[...new Set(servers.flatMap(({ tags }) => tags))].map((tag) => ({ kind: "tag", tag }))];
      const select = h("select", { id: "rule-place" }, choices.map((item, index) => h("option", { value: index }, selectorName(item, servers))));
      ask({ title: `Add a place to “${name}”`, content: [h("label", { for: "rule-place" }, "Where to run the plugins"), select], label: "Add place",
        act: () => send({ kind: "binding.create", policy: name, selector: choices[select.value] }) });
    };
    const remove = (item) => ask({
      title: item ? `Remove ${title(item)} from “${name}”?` : `Delete “${name}”?`,
      content: [h("p", {}, "This affects every plugin in the rule.")],
      label: item ? "Remove place" : "Delete rule", danger: true,
      act: () => send(item ? { kind: "binding.remove", id: item.id } : { kind: "policy.delete", policy: name }),
    });
    return h("div", { class: "rule" }, h("strong", {}, name),
      h("p", {}, listed(ids.map((id) => nameOf(plugins.find((plugin) => plugin.pluginId === id) ?? { pluginId: id }))) || "No plugins"),
      bound.map((item) => h("div", { class: "actions" }, title(item), h("button", { class: "btn-quiet", type: "button", "aria-label": `Remove ${title(item)} from ${name}`, onclick: () => remove(item) }, "Remove"))),
      h("div", { class: "actions" }, h("button", { class: "btn", type: "button", onclick: edit }, "Change plugins"),
        h("button", { class: "btn", type: "button", onclick: choose }, "Add place"),
        !bound.length && h("button", { class: "btn btn-danger", type: "button", onclick: () => remove() }, "Delete rule")));
  }
  const active = shared.filter(({ plugins }) => plugins.includes(pluginId));
  const other = shared.filter((policy) => !active.includes(policy));
  return [active.map(rule), other.length > 0 && h("details", { class: "rule" }, h("summary", {}, "Other shared rules"), other.map(rule))];
}
