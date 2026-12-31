// A setup answer belongs to a person and a pinned plugin, independently of where it runs.
// Only the readiness bit survives a restart. Messages stay in memory for that person's window.
import { isDeepStrictEqual } from "node:util";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import { SETUP_MS, supportsSetup } from "../runtime/check.mjs";
import { SlotError } from "../runtime/limits.mjs";
import { ConfigurationRequestError } from "./configuration.mjs";

/** Whether a plugin's setup check answered as the contract says: ready, or what to say, about the plugin or about settings that it has. */
function isAnswer(answer, settings) {
  if (answer === true) return true;
  if (!isApiValue("SetupAnswer", answer)) return false;
  const messages = typeof answer === "string" ? [answer] : Object.values(answer);
  return messages.every((message) => message.trim()) && (typeof answer === "string" || Object.keys(answer).every((key) => Object.hasOwn(settings, key)));
}

export function createSetup({ plugins, configuration, workerHost, events, log }) {
  const stopped = new AbortController();
  const current = new Map();
  const drafts = new Set();
  const revoked = (entry) => entry.pinned.trust.revokedAt !== null;
  const lastReady = (userId, entry) => !revoked(entry) && (!supportsSetup(entry.pinned.manifest.backend) || configuration.wasReady(userId, entry.pluginId));
  const unavailable = (userId, entry) => ({ ready: lastReady(userId, entry), unavailable: true });
  const keyOf = (userId, pluginId) => `${userId} ${pluginId}`;
  const notify = (userId, pluginId) => events.notifyPluginChanged(pluginId, "updated", userId);

  async function ask(userId, entry, input, signal) {
    const { pluginId, releaseDir, pinned: { manifest } } = entry;
    const backend = manifest.backend;
    if (revoked(entry)) return { ready: false, unavailable: true };
    if (!supportsSetup(backend)) return { ready: true };
    if (!plugins.isVerifiedForSetup(entry.pinned)) return unavailable(userId, entry);
    try {
      const { settings = {} } = manifest.configuration ?? {};
      const answer = await workerHost.checkSetup({ pluginId, userId, packageDir: releaseDir, module: backend.module, input: input ?? configuration.setupInput(userId, pluginId), acceptsAnswer: (said) => isAnswer(said, settings), deadlineMs: SETUP_MS, signal });
      if (!isAnswer(answer, settings)) return unavailable(userId, entry);
      return answer === true ? { ready: true } : { ready: false, problem: answer };
    } catch (error) {
      if (error instanceof SlotError) throw new ConfigurationRequestError(503, "unavailable", "The Controller is busy. Try again.", { target: { kind: "controller" } });
      return unavailable(userId, entry);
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
    const pending = { pluginId, userId, abort, answer: previous?.answer ?? { ready: lastReady(userId, entry) } };
    current.set(key, pending);
    const replacement = () => current.get(key)?.promise ?? (revoked(entry) ? unavailable(userId, entry) : pending.answer);
    // Installation can also publish a team revision. Start once both are in force.
    pending.promise = Promise.resolve().then(async () => {
      if (abort.signal.aborted) return replacement();
      const answer = await ask(userId, entry, null, abort.signal);
      if (current.get(key) !== pending) return replacement();
      if (!answer.unavailable) configuration.rememberReady(userId, pluginId, answer.ready);
      if (refresh && !isDeepStrictEqual(pending.answer, answer)) notify(userId, pluginId);
      pending.answer = answer;
      return answer;
    }).catch((error) => {
      // A full queue says nothing about the plugin. The next read can try again.
      if (current.get(key) === pending) current.delete(key);
      throw error;
    });
    return pending.promise;
  }

  // A full queue still refuses an explicit retry or save. A list can report the last
  // decision for this plugin without losing other answers or caching the queue failure.
  async function forList(userId, entry) {
    try {
      return await status(userId, entry.pluginId);
    } catch (error) {
      if (!(error instanceof ConfigurationRequestError) || error.status !== 503) throw error;
      return unavailable(userId, entry);
    }
  }

  function refreshPerson(pluginId, userId) {
    status(userId, pluginId, true).catch(() => log("setup-failed", { pluginId }));
  }

  function signedIn(userId) {
    for (const { pluginId } of plugins.listInstalledPlugins()) refreshPerson(pluginId, userId);
  }

  function refresh(pluginId, userId) {
    // Cancel waiting saves before stopping status workers can free a slot for them.
    for (const draft of drafts) {
      if (draft.pluginId === pluginId && (userId === undefined || userId === draft.userId)) draft.controller.abort();
    }
    const connected = events.connectedUsers();
    const installed = plugins.getInstalledPlugin(pluginId);
    // Drop stale answers without asking about offline people. People reads the last saved decision.
    for (const [key, cached] of current) {
      if (cached.pluginId !== pluginId || (userId !== undefined && cached.userId !== userId)) continue;
      if (installed && connected.has(cached.userId)) continue;
      current.delete(key);
      cached.abort?.abort();
    }
    if (!installed) return;
    for (const id of connected) {
      if (userId === undefined || userId === id) refreshPerson(pluginId, id);
    }
  }

  function teamChanged(base, previous) {
    for (const { pluginId } of plugins.listInstalledPlugins()) {
      const inputs = (revision) => [revision.layer.plugins[pluginId]?.settings, revision.owner?.[pluginId], revision.locked?.[pluginId], revision.schemas[pluginId]];
      const on = (revision) => revision.required?.[pluginId] || revision.layer.plugins[pluginId]?.enabled;
      if ((!on(previous) && on(base)) || !isDeepStrictEqual(inputs(previous), inputs(base))) refresh(pluginId);
    }
  }

  // Personal layers replace the whole stack. Check only the plugins edited by this save,
  // so an unfinished optional plugin never prevents setting up another one.
  async function checkDraft(userId, saved, proposed, after, owner) {
    const values = (layers, id) => layers.flatMap(({ plugins }) => {
      const settings = plugins[id]?.settings;
      return settings && Object.keys(settings).length ? [settings] : [];
    });
    const entries = plugins.listInstalledPlugins().filter(({ pluginId }) => !isDeepStrictEqual(values(saved, pluginId), values(proposed, pluginId)));
    // A personal save is atomic. Invalidating any one answer cancels the whole proposal.
    const controller = new AbortController();
    const signal = AbortSignal.any([stopped.signal, controller.signal]);
    const checks = entries.map((entry) => ({ entry, pluginId: entry.pluginId, userId, controller }));
    try {
      await Promise.all(checks.map(async (draft) => {
        const { pluginId } = draft;
        drafts.add(draft);
        draft.result = await ask(userId, draft.entry, { settings: after[pluginId]?.settings ?? {}, owner: owner?.[pluginId] ?? {} }, signal);
      }));
    } catch (error) {
      controller.abort();
      throw error;
    } finally {
      for (const draft of checks) drafts.delete(draft);
    }
    return {
      accept() {
        for (const { pluginId, entry, result } of checks) {
          if (signal.aborted || revoked(entry) || plugins.getInstalledPlugin(pluginId)?.pinned !== entry.pinned) {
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
        for (const { pluginId, result } of checks) {
          const previous = current.get(keyOf(userId, pluginId));
          previous?.abort?.abort();
          current.set(keyOf(userId, pluginId), { pluginId, userId, promise: Promise.resolve(result), answer: result });
          if (!isDeepStrictEqual(previous?.answer, result)) notify(userId, pluginId);
        }
      },
    };
  }

  return {
    status, forList, refresh, signedIn, refreshPerson, teamChanged, lastReady, checkDraft,
    close() {
      stopped.abort();
      for (const entry of current.values()) entry.abort?.abort();
      current.clear();
    },
  };
}
