// A setup answer belongs to a person and a pinned plugin, independently of where it runs.
// Only the readiness bit survives a restart. Messages stay in memory for that person's window.
import { isDeepStrictEqual } from "node:util";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { CHECK_MS } from "../runtime/check.mjs";
import { ConfigurationRequestError } from "./configuration.mjs";

export function createSetup({ plugins, accounts, configuration, workerHost, events, log }) {
  const stopped = new AbortController();
  const current = new Map();
  const keyOf = (userId, pluginId) => `${userId} ${pluginId}`;
  const notify = (userId, pluginId) => events.notifyPluginChanged(pluginId, "updated", userId);

  async function ask(userId, entry, input, signal) {
    const { pluginId, releaseDir, pinned: { manifest, trust } } = entry;
    const backend = manifest.backend;
    if (backend?.runtime !== "javascript" || backend.backendContract !== "1.6") return { ready: true };
    const fault = () => ({ ready: configuration.wasReady(userId, pluginId), unavailable: true });
    if (!plugins.isStartupValidated() || trust.revokedAt !== null) return fault();
    try {
      const answer = await workerHost.checkSetup({ pluginId, userId, packageDir: releaseDir, module: backend.module, input: input ?? configuration.setupInput(userId, pluginId), deadlineMs: CHECK_MS, signal });
      if (answer === true) return { ready: true };
      if (!isApiValue("SetupAnswer", answer)) return fault();
      const messages = typeof answer === "string" ? [answer] : Object.values(answer);
      if (messages.some((message) => !message.trim())) return fault();
      if (typeof answer === "object" && Object.keys(answer).some((key) => !Object.hasOwn(manifest.configuration?.settings ?? {}, key))) return fault();
      return { ready: false, problem: answer };
    } catch {
      return fault();
    }
  }

  // A newer sign-in, pin, team revision or explicit retry replaces the pending answer.
  function status(userId, pluginId, refresh = false) {
    const key = keyOf(userId, pluginId);
    const previous = current.get(key);
    if (previous && !refresh) return previous.promise;
    previous?.abort?.abort();
    const entry = plugins.getInstalledPlugin(pluginId);
    if (!entry || stopped.signal.aborted) return Promise.resolve({ ready: false, unavailable: true });
    const abort = new AbortController();
    const pending = { abort, answer: previous?.answer };
    current.set(key, pending);
    // Installation can also publish a team revision. Start once both are in force.
    pending.promise = Promise.resolve().then(async () => {
      if (abort.signal.aborted) return status(userId, pluginId);
      const answer = await ask(userId, entry, null, abort.signal);
      if (current.get(key) !== pending) return status(userId, pluginId);
      if (!answer.unavailable) configuration.rememberReady(userId, pluginId, answer.ready);
      if (refresh && !isDeepStrictEqual(pending.answer ?? { ready: true }, answer)) notify(userId, pluginId);
      pending.answer = answer;
      return answer;
    });
    return pending.promise;
  }

  function refresh(pluginId, userId) {
    const users = userId === undefined ? accounts.people().map(({ user }) => user.userId) : [userId];
    const ids = pluginId === undefined ? plugins.listInstalledPlugins().map((entry) => entry.pluginId) : [pluginId];
    for (const id of ids) {
      for (const person of users) {
        if (!plugins.getInstalledPlugin(id)) {
          const key = keyOf(person, id);
          current.get(key)?.abort?.abort();
          current.delete(key);
          continue;
        }
        status(person, id, true).catch(() => log("setup-failed", { pluginId: id }));
      }
    }
  }

  // Personal layers replace the whole stack. Check only the plugins edited by this save,
  // so an unfinished optional plugin never prevents setting up another one.
  async function checkDraft(userId, saved, proposed, after, owner) {
    const values = (layers, id) => layers.flatMap(({ plugins }) => plugins[id]?.settings ? [plugins[id].settings] : []);
    const resubmitted = isDeepStrictEqual(saved, proposed);
    const entries = plugins.listInstalledPlugins().filter(({ pluginId }) => {
      const draft = values(proposed, pluginId);
      return resubmitted ? draft.length > 0 : !isDeepStrictEqual(values(saved, pluginId), draft);
    });
    const checks = await Promise.all(entries.map(async (entry) => {
      const { pluginId } = entry;
      const previous = current.get(keyOf(userId, pluginId));
      const result = await ask(userId, entry, { settings: after[pluginId]?.settings ?? {}, owner: owner?.[pluginId] ?? {} }, stopped.signal);
      return { pluginId, previous, result, pinned: entry.pinned };
    }));
    return {
      accept() {
        for (const { pluginId, previous, pinned, result } of checks) {
          if (plugins.getInstalledPlugin(pluginId)?.pinned !== pinned || current.get(keyOf(userId, pluginId)) !== previous) {
            throw new ConfigurationRequestError(409, "revision_conflict", "The plugin changed. Reload before saving.");
          }
          if (result.unavailable || !result.ready) {
            const message = result.unavailable ? "The plugin did not answer. Try again." : typeof result.problem === "string" ? result.problem : Object.values(result.problem)[0];
            throw new ConfigurationRequestError(422, "invalid_configuration", message, { pluginId, setup: result });
          }
        }
        return entries.map(({ pluginId }) => pluginId);
      },
      committed() {
        for (const { pluginId, previous, result } of checks) {
          previous?.abort?.abort();
          current.set(keyOf(userId, pluginId), { promise: Promise.resolve(result), answer: result });
          if (!isDeepStrictEqual(previous?.answer, result)) notify(userId, pluginId);
        }
      },
    };
  }

  return {
    status, refresh, checkDraft,
    close() {
      stopped.abort();
      for (const entry of current.values()) entry.abort?.abort();
      current.clear();
    },
  };
}
