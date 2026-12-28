// What is left to do for a plugin on the places where it runs, on its page. What its check answers is shown as
// the text it is. The person runs the command themselves, and has the place checked again.
import { ask, h } from "./dom.js";
import { checkState, placeName, targetKey } from "./words.js";

/** `redraw` draws the page again with what is known, and `refresh` after reading it from the Controller. */
export function createChecks({ request, refresh, redraw, showToast }) {
  /** The places that an owner waits for, by plugin and place. */
  const checking = new Set();

  /** Has a place checked again. Answers what the check found, or undefined when Kiroshi could not have it checked. */
  async function check({ pluginId }, { kind, agentId, environmentId }) {
    const { ok, body } = await request(`plugins/${pluginId}/check`, { method: "POST", body: { target: kind === "controller" ? { kind } : { kind, agentId, environmentId } } });
    await refresh();
    return ok ? body.result : undefined;
  }

  const outcome = (result, place) => (result === undefined ? `Kiroshi could not check ${place}. Try again.` : result.state === "ready" ? `Nothing is left to do on ${place}.` : result.state === "action-needed" ? `One step is left on ${place}.` : checkState(result).detail);

  function command(text) {
    const said = h("span", { class: "muted", role: "status" });
    const copy = () => navigator.clipboard.writeText(text).then(() => "Copied.", () => "Your browser did not copy it. Select the command and copy it.").then((words) => said.replaceChildren(words));
    // A browser has no clipboard for a page that came without TLS from another machine.
    return [h("pre", { class: "command" }, h("code", {}, text)), navigator.clipboard && h("p", { class: "actions" }, h("button", { type: "button", id: "copy-command", class: "btn btn-small", onclick: () => void copy() }, "Copy command"), said)].filter(Boolean);
  }

  function show(plugin, target, step) {
    const place = placeName(target);
    ask({
      title: step.title,
      content: [h("p", {}, step.text), h("p", {}, `Run this yourself on ${place}. Kiroshi does not run it:`), ...command(step.command.trimEnd())],
      label: "Check again",
      busy: "Checking…",
      dismiss: "Close",
      async act() {
        const result = await check(plugin, target);
        if (JSON.stringify(result) === JSON.stringify(step)) return "This step is still left.";
        if (result === undefined || result.state === "unknown") return outcome(result, place);
        // Nothing is left, or another step, which the page shows now.
        showToast(outcome(result, place));
        return undefined;
      },
    });
  }

  async function again(plugin, target, key) {
    if (checking.has(key)) return;
    checking.add(key);
    redraw();
    const result = await check(plugin, target);
    checking.delete(key);
    redraw();
    showToast(outcome(result, placeName(target)));
  }

  return {
    /** The state of a place, with what an owner can do about it as `action`. Undefined for a plugin without a check, or where it does not run. */
    stateOn(plugin, target) {
      const result = plugin.checks?.find((entry) => targetKey(entry.target) === targetKey(target))?.result;
      if (result === undefined) return undefined;
      const place = h("span", { class: "visually-hidden" }, ` ${placeName(target)}`);
      const key = `${plugin.pluginId} ${targetKey(target)}`;
      const button = (id, onclick, label, more = {}) => h("button", { type: "button", id: `${id}-${targetKey(target)}`, class: "btn", onclick, ...more }, label, place);
      const action =
        result.state === "action-needed"
          ? button("step", () => show(plugin, target, result), "Show it")
          : ["failed", "timeout", "invalid_answer"].includes(result.reason) && button("check", () => void again(plugin, target, key), checking.has(key) ? "Checking…" : "Check again", { "aria-disabled": checking.has(key) && "true" });
      return { ...checkState(result), action };
    },
  };
}
