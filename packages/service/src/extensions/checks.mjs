// What is left to do for a plugin on the host of each target, as the check that its manifest names says it.
// Only this starts a check. It asks once a plugin is active on a target, again when the Agent or its server
// was away, and when an owner asks. What it found stays in memory and changes nothing about the plugin.
import { randomUUID } from "node:crypto";

import { assignedPlugins, idKey, isApiValue, placementStatus, protocolDefinesCheck, targetKey, targetsOf } from "@wyrd-company/kiroshi-service-contract";

import { CHECK_MS, runCheck } from "../runtime/check.mjs";

const unknown = (reason) => ({ state: "unknown", reason });
/** Errors of a check that did not run to its end, because the target went away. They say nothing about its host. */
const NOT_ASKED = new Set(["unavailable", "interrupted", "cancelled"]);

/** What nobody sees in a text, or takes for a space. An owner sees all that they copy from an answer, line breaks and tabs included. */
const UNSEEN = /[[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]--[\n\t ]]/v;

/** What a check found, from what its operation returned or ended with. */
function resultOf({ result, error }) {
  if (error === undefined) return isApiValue("CheckAnswer", result) && !Object.values(result).some((text) => UNSEEN.test(text)) ? result : unknown("invalid_answer");
  return unknown({ timeout: "timeout", invalid_reply: "invalid_answer" }[error.code] ?? "failed");
}

/** `changed` is called with the ID of a plugin when what is left to do for it on a target became something else. */
export function createPluginChecks({ plugins, agents, workerHost, changed, log = () => {} }) {
  /** The last answer for a plugin on a target, with the version and the connection it came from. */
  const answers = new Map();
  /** The checks that run now. */
  const running = new Map();
  /** For each place, the plugins that it is still asked about. */
  const waiting = new Map();
  const stopped = new AbortController();

  /** An owner can let an Agent run beside another server, whose answers are its own. */
  const placeOf = (target) => idKey(targetKey(target), target.environmentId ?? "");
  const keyOf = (target, pluginId) => idKey(targetKey(target), target.environmentId ?? "", pluginId);
  const versionOf = (pluginId) => plugins.getInstalledPlugin(pluginId)?.version;
  const checkOf = (pluginId) => plugins.getInstalledPlugin(pluginId)?.pinned.manifest.backend?.check;
  /** The version and the connection that an answer has to come from, or the target is asked again. */
  const sourceOf = (target, version) => `${version} ${target.kind === "controller" ? "" : agents.connectionOf(target.agentId)?.connectionId}`;

  /** What is left to do for a version of a plugin on a target, from its last answer there. */
  function resultFor(target, pluginId, version) {
    const answer = answers.get(keyOf(target, pluginId));
    return answer?.version === version ? answer.result : unknown("not_checked");
  }

  /** Why a plugin is not active on a target, as a call to it is told, or undefined when it is. */
  function whyInactive(target, pluginId, model = agents.getControllerModel()) {
    const agent = model.agents.find(({ agentId, server }) => agentId === target.agentId && server.environmentId === target.environmentId);
    const plugin = model.plugins.find((candidate) => candidate.pluginId === pluginId);
    const reason =
      target.kind === "agent" && agent?.state !== "approved"
        ? "no_agent"
        : !plugin || !assignedPlugins(model, agent).has(pluginId)
          ? "not_assigned"
          : placementStatus(model, plugin, target, agent).reason;
    return reason && { code: "unavailable", reason, target: target.kind === "controller" ? target : { kind: "server", environmentId: target.environmentId }, message: "The plugin is not active on this target." };
  }

  /** Runs the check, or answers undefined without asking an Agent of a protocol that has none. */
  function outcomeOn(target, { pluginId, version, releaseDir, pinned: { manifest } }) {
    const { runtime, module: modulePath, check: operation } = manifest.backend;
    if (target.kind === "controller") return runCheck(workerHost, { invocationId: `check-${randomUUID()}`, pluginId, backend: { runtime, packageDir: releaseDir, modulePath, manifest }, target, signal: stopped.signal });
    if (!protocolDefinesCheck(agents.connectionOf(target.agentId).protocol)) return undefined;
    return agents.askCheck({ target, plugin: { pluginId, version }, operation, deadlineAt: Date.now() + CHECK_MS });
  }

  async function run(target, pluginId) {
    if (!checkOf(pluginId)) return { error: { code: "unknown_operation", message: "This plugin declares no check." } };
    const inactive = whyInactive(target, pluginId);
    if (inactive) return { error: inactive };
    const plugin = plugins.getInstalledPlugin(pluginId);
    const { version } = plugin;
    const source = sourceOf(target, version);
    const outcome = await outcomeOn(target, plugin);
    // What was known stays when the plugin or the target left meanwhile, or when the check did not run to its end.
    const left = whyInactive(target, pluginId);
    if (left) return { error: left };
    // It answered for a version that was replaced meanwhile. Whoever waits gets the answer of the new one.
    if (versionOf(pluginId) !== version) return check(target, pluginId);
    if (NOT_ASKED.has(outcome?.error?.code)) return { error: outcome.error };
    if (outcome?.error) log("plugin-check-failed", { pluginId, target: targetKey(target), code: outcome.error.code });
    const result = outcome === undefined ? unknown("agent_protocol") : resultOf(outcome);
    const before = resultFor(target, pluginId, version);
    answers.set(keyOf(target, pluginId), { version, source, result });
    if (JSON.stringify(result) !== JSON.stringify(before)) changed(pluginId);
    return { result };
  }

  /** Names a check that runs: of the version of a plugin that is installed now, on a target. */
  const runOf = (target, pluginId) => `${keyOf(target, pluginId)} ${versionOf(pluginId)}`;

  /** Checks a target, or takes the answer of the check that runs there for the same version already. */
  function check(target, pluginId) {
    const key = runOf(target, pluginId);
    if (!running.has(key)) running.set(key, run(target, pluginId).finally(() => running.delete(key)));
    return running.get(key);
  }

  /** Whether a plugin is active on a target and did not answer since it is. */
  const isDue = (target, pluginId, model) => !whyInactive(target, pluginId, model) && answers.get(keyOf(target, pluginId))?.source !== sourceOf(target, versionOf(pluginId));

  /** Asks a target about one plugin after another. Whatever a check does there, it is one worker at a time. */
  async function askInTurn(target, line) {
    waiting.set(placeOf(target), line);
    for (const pluginId of line) {
      line.delete(pluginId);
      try {
        // One that runs already may be for the connection before.
        await running.get(runOf(target, pluginId));
        if (!stopped.signal.aborted && isDue(target, pluginId)) await check(target, pluginId);
      } catch (error) {
        log("plugin-check-failed", { pluginId, target: targetKey(target), message: error.message });
      }
    }
    waiting.delete(placeOf(target));
  }

  /** Asks each target about the plugins that are due there, and forgets those that left it. */
  function look() {
    const model = agents.getControllerModel();
    const placed = new Set();
    for (const { target, agent } of targetsOf(model)) {
      const checked = [...assignedPlugins(model, agent).keys()].filter(checkOf);
      for (const pluginId of checked) {
        const key = keyOf(target, pluginId);
        placed.add(key);
        // Its answer is from before the server was away, such as while it was started again.
        if (answers.has(key) && whyInactive(target, pluginId, model)) answers.get(key).source = null;
      }
      const due = checked.filter((pluginId) => isDue(target, pluginId, model));
      const line = waiting.get(placeOf(target));
      if (line) for (const pluginId of due) line.add(pluginId);
      else if (due.length > 0) void askInTurn(target, new Set(due));
    }
    for (const key of answers.keys()) if (!placed.has(key)) answers.delete(key);
  }

  const unsubscribe = agents.onActiveChanged(look);

  return {
    check,
    declaresCheck: (pluginId) => checkOf(pluginId) !== undefined,
    resultFor,
    close() {
      stopped.abort();
      unsubscribe();
    },
  };
}
