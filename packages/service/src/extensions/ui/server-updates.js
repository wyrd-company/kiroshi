// What the Servers page says and does about updating servers to the Controller's release.
import { box, h } from "./dom.js";
import { counted, listed } from "./words.js";

const GOES_ON = new Set(["queued", "staging", "waiting_idle", "restarting"]);
const LOCAL = "https://wyrd.foo/docs/kiroshi/manage-agents#update-an-agent";

/** Whether `a` is an older release than `b`. A prerelease counts as its release, which is near enough to say what is behind. */
function isOlder(a, b) {
  const [left, right] = [a, b].map((version) => version.split(/[-+]/u)[0].split(".").map(Number));
  const index = left.findIndex((number, at) => number !== right[at]);
  return index === -1 ? a !== b && a.includes("-") : left[index] < right[index];
}

const isActive = (rollout) => rollout?.phase === "running" || rollout?.phase === "cancelling";

/** Why an attempt ended, in a sentence. The Agent's own words stay as they are. */
const REASONS = {
  busy: "A plugin worked there for the whole two minutes that Kiroshi waited. Try again when it is quieter.",
  deadline: "It did not get to its restart in time.",
  staging_timeout: "Downloading and checking the release took longer than five minutes.",
  waiting_idle_timeout: "The server did not say that it was done waiting for plugins.",
  restarting_timeout: "It did not come back within two minutes. This page shows it as soon as it does.",
  controller_restart: "The Controller restarted during the update.",
  update_in_progress: "Somebody was updating it on the server itself.",
};
const why = ({ reason }) => REASONS[reason] ?? reason;

/** How one server's attempt ended, for Activity. */
export function attemptWords(phase, reason) {
  const words = { succeeded: "updated", rolled_back: "went back to the release before.", failed: "failed.", deferred: "was too busy.", timed_out: "took too long.", disconnected: "was cut off.", cancelled: "not touched" }[phase];
  return [words, !["succeeded", "cancelled"].includes(phase) && why({ reason })].filter(Boolean).join(" ");
}

/** What an owner did, for Activity. */
export function updateTitle({ targetVersion, agents }) {
  const done = agents.filter(({ phase }) => phase === "succeeded").length;
  const all = agents.length === 1 ? agents[0].name : counted(agents.length, "server", "servers");
  if (done === 0) return `Tried to update ${all} to ${targetVersion}`;
  return `Updated ${done < agents.length ? `${done} of ` : ""}${all} to ${targetVersion}`;
}

/**
 * Everything the page shows of updates: `bar` and `notice` above the list, `rowOf(agent)` with what a
 * server's row says, and `actionFor(agent)` with the entry of its menu. `start(agentId)` updates one
 * server or all, and `stop()` stops the ones that wait.
 */
export function serverUpdates({ controllerVersion: version, rollout, agents }, { isOwner, start, stop }) {
  const approved = agents.filter(({ state, runtime }) => state === "approved" && runtime);
  // The Controller names its version only to a caller of API 1.7.
  const behind = (agent) => version !== undefined && agent.runtime !== undefined && isOlder(agent.runtime.kiroshi, version);
  const canUpdate = (agent) => behind(agent) && agent.updateSupport === "devcontainer-feature";
  const isThere = (agent) => agent.connected && agent.reason !== "reconciling";
  const names = new Map(agents.map(({ agentId, name }) => [agentId, name]));
  const active = isActive(rollout);
  const first = rollout && { name: names.get(rollout.canaryAgentId) ?? "A removed server", ...rollout.agents.find(({ agentId }) => agentId === rollout.canaryAgentId).updateState };
  const mine = (agentId) => (active ? rollout.agents.find((entry) => entry.agentId === agentId)?.updateState : undefined);

  function rowOf(agent) {
    const state = mine(agent.agentId) ?? agent.updateState;
    const running = agent.runtime?.kiroshi;
    if (active && state && GOES_ON.has(state.phase)) {
      if (state.phase === "queued") return { tone: "neutral", label: "Waits its turn", notes: [`Still on Kiroshi ${running}`] };
      if (state.phase === "staging") return { tone: "neutral", label: `Downloading ${version}`, notes: [`Kiroshi ${running} keeps running`] };
      if (state.phase === "waiting_idle") return { tone: "warning", label: "Waiting for a plugin to finish", notes: [`${version} is ready. The Agent restarts once no plugin works here.`] };
      return running === version && agent.connected ? { tone: "neutral", label: "Checking", notes: [`Back on Kiroshi ${version}. It stays once it has shown that it works.`] } : { tone: "neutral", label: `Restarting on ${version}`, notes: ["T3 Code and its threads keep running"] };
    }
    if (!behind(agent)) return { notes: [] };
    const notes = [agent.connected ? `Still on Kiroshi ${running}` : `Kiroshi ${running} when it was last here`];
    // The last attempt counts until the server is on that release or the Controller has moved on from it.
    if (isOwner && state?.targetVersion === version && !["succeeded", "cancelled"].includes(state.phase)) {
      const label = { rolled_back: `Went back to ${running}`, failed: "Update failed", deferred: "Too busy to update", timed_out: "Update took too long", disconnected: "Update cut off" }[state.phase];
      const serious = state.phase === "rolled_back" || state.phase === "failed";
      return { tone: serious ? "error" : "warning", label: agent.connected ? label : undefined, notes: [...(state.phase === "rolled_back" ? [] : notes), why(state)].filter(Boolean) };
    }
    if (isOwner && !canUpdate(agent)) notes.push(["Update it once on the server itself. ", h("a", { href: LOCAL, target: "_blank", rel: "noopener noreferrer" }, "How to update a server")]);
    else if (isOwner && !agent.connected) notes[0] += ". Update it once it is back.";
    return { notes };
  }

  function notice() {
    if (!isOwner || !rollout || rollout.targetVersion !== version) return null;
    const rest = rollout.counts.total - 1;
    const others = counted(rest, "other server", "other servers");
    if (rollout.phase === "running" && GOES_ON.has(first.phase)) {
      return box("info", `Updating ${first.name} to ${version}${rest > 0 ? " first" : ""}`, rest > 0 ? `The ${others} ${rest === 1 ? "waits" : "wait"} until ${first.name} works on ${version}.` : "T3 Code and its threads keep running.", null, "update");
    }
    if (rollout.phase === "running") return box("success", `${first.name} works on ${version}`, `Kiroshi updates the ${others} now, up to four at a time.`);
    if (rollout.phase === "cancelling") return box("info", "Stopping the update", "Servers that restart already finish first. Press Stop now to wait for none of them.");
    // A notice stays only while there is something to do about it.
    const failed = agents.filter((agent) => agent.state === "approved" && behind(agent) && rollout.agents.some(({ agentId, updateState: { phase } }) => agentId === agent.agentId && !["succeeded", "cancelled"].includes(phase)));
    if (failed.length === 0) return null;
    if (rollout.phase === "halted") {
      const back = first.phase === "rolled_back" ? `${first.name} went back to ${agents.find(({ agentId }) => agentId === rollout.canaryAgentId)?.runtime.kiroshi} by itself and keeps working.` : `${first.name} keeps running the release it had.`;
      return box("error", `${first.name} could not be updated to ${version}`, [back, rest > 0 && `Kiroshi did not touch the ${others}.`].filter(Boolean).join(" "));
    }
    if (rollout.phase === "interrupted") return box("warning", "The Controller restarted during the update", "Servers that had not begun keep their release. Update them again when you are ready.");
    if (rollout.phase === "completed_with_failures") return box("warning", `${counted(failed.length, "server was", "servers were")} not updated`, `${listed(failed.map(({ name }) => name))} ${failed.length === 1 ? "keeps its" : "keep their"} release. The row of each says why.`);
    return null;
  }

  function bar() {
    if (!isOwner) return null;
    const late = approved.filter(behind);
    if (late.length === 0 && !active) return null;
    const current = approved.filter((agent) => !behind(agent)).length;
    const title = `${current} of ${counted(approved.length, "server", "servers")} ${current === 1 ? "is" : "are"} on ${version}`;
    const ready = late.filter((agent) => canUpdate(agent) && isThere(agent));
    const offline = late.filter((agent) => canUpdate(agent) && !isThere(agent)).length;
    const byHand = late.filter((agent) => !canUpdate(agent)).length;
    const words = active
      ? "T3 Code and its threads keep running. Each server waits until no plugin works on it."
      : [
        ready.length > 1 && "One server goes first. The others follow once it works.",
        ready.length === 1 && "T3 Code and its threads keep running.",
        offline > 0 && `${offline} offline.`,
        byHand > 0 && `${counted(byHand, "needs", "need")} an update on the server itself.`,
      ].filter(Boolean).join(" ");
    const again = ready.some(({ updateState }) => updateState?.targetVersion === version && !["succeeded", "cancelled"].includes(updateState.phase));
    const label = ready.length === 1 ? `Update ${ready[0].name}` : `Update ${counted(ready.length, "server", "servers")}`;
    return h("section", { class: "panel update-bar", "aria-label": "Server updates" },
      h("div", {}, h("h2", {}, title), h("p", {}, words)),
      h("div", { class: "actions" },
        active && h("button", { type: "button", class: "btn", id: "stop-updates", onclick: () => stop() }, rollout.phase === "cancelling" ? "Stop now" : "Stop"),
        !active && ready.length > 0 && h("button", { type: "button", class: "btn btn-primary", id: "update-servers", onclick: () => start() }, again ? `${label} again` : label)));
  }

  return {
    bar: bar(),
    notice: notice(),
    rowOf,
    actionFor: (agent) => (isOwner && !active && canUpdate(agent) && isThere(agent) ? [`Update to ${version}`, () => start(agent.agentId)] : null),
  };
}
