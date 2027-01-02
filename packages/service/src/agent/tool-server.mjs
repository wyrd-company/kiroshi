// The command started by T3 Code knows its thread. Only the Agent knows which exports are active,
// on which server, at which pin. Keep one connection per command so it sees list changes too.
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { lstatSync, unlinkSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { once } from "node:events";
import { isApiValue } from "@wyrd-company/kiroshi-service-contract";
import { invalidInputError } from "../runtime/errors.mjs";

function prefixFor(pluginId, active) {
  const short = pluginId.split(".").at(-1);
  return active.some((other) => other.pluginId !== pluginId && other.pluginId.split(".").at(-1) === short)
    ? pluginId.replaceAll(".", "_") : short;
}

// An empty list is authoritative only once every candidate has answered or timed out.
export async function discoverTools(assignment, active, packages, workerHost, log, { signal, publish, previous } = {}) {
  const candidates = active.flatMap((plugin) => {
    const { pluginId, version } = plugin;
    const settings = assignment.find((item) => item.pluginId === pluginId && item.version === version)?.toolSettings;
    if (settings === undefined) return [];
    const backend = typeof packages.acquireBackend === "function" ? packages.acquireBackend(pluginId, version) : packages.resolveBackend(pluginId, version);
    if (backend?.runtime !== "javascript" || backend.manifest.backend.backendContract !== "1.6" || !backend.manifest.uses.includes("agent.tools")) {
      backend?.release?.();
      return [];
    }
    return [{ plugin, settings, backend, prefix: prefixFor(pluginId, active) }];
  });
  // Keep unchanged tools callable while checking again. Withdraw old pins, names and settings immediately.
  const entries = new Map();
  for (const [name, entry] of previous ?? []) {
    const next = candidates.find(({ plugin }) => plugin.pluginId === entry.plugin.pluginId);
    if (next && next.plugin.version === entry.plugin.version && name === `${next.prefix}_${entry.tool}` && isDeepStrictEqual(entry.settings, next.settings)) entries.set(name, entry);
  }
  let pending = candidates.length;
  publish?.(entries, pending);
  await Promise.all(candidates.map(async ({ plugin, settings, backend, prefix }) => {
    const { pluginId, version } = plugin;
    let check;
    try {
      check = await workerHost.validateBackend({ pluginId, backend: backend.manifest.backend, packageDir: backend.packageDir, toolSettings: settings, deadlineMs: 5_000, signal });
    } catch {
      check = { ok: false, reason: "backend_failed" };
    } finally {
      backend.release?.();
    }
    if (signal?.aborted) return;
    for (const [name, entry] of entries) if (entry.plugin.pluginId === pluginId) entries.delete(name);
    if (!check.ok) log("agent-tool-list-failed", { pluginId, version, reason: check.reason });
    for (const declaration of check.ok ? check.details.tools : []) {
      const name = `${prefix}_${declaration.name}`;
      if (!/^[A-Za-z0-9_-]{1,64}$/u.test(name)) {
        log("agent-tool-name-too-long", { name, pluginId });
        continue;
      }
      entries.set(name, { plugin, tool: declaration.name, settings, descriptor: { ...declaration, name } });
    }
    pending -= 1;
    publish?.(entries, pending);
  }));
  return entries;
}

export function createToolServer({ state, serverSessions, environmentId, call, log }) {
  const path = join(state, "tools.sock");
  const transport = { type: "stdio", command: process.execPath, args: [fileURLToPath(new URL("./tool-command.mjs", import.meta.url)), path] };
  const clients = new Set();
  let entries = new Map();
  let available = false;
  let published;
  let discovery;
  let discovering;
  let queue = Promise.resolve();
  let retry;
  let stopped = false;
  let server;

  const send = (client, message) => client.write(JSON.stringify(message) + "\n");
  function accept(client) {
    const calls = new Map();
    clients.add(client);
    client.on("error", () => client.destroy());
    client.on("close", () => {
      clients.delete(client);
      for (const abort of calls.values()) abort.abort();
    });
    createInterface({ input: client }).on("error", () => client.destroy()).on("line", async (line) => {
      let request;
      try { request = JSON.parse(line); } catch { return client.destroy(); }
      if (!request || typeof request !== "object") return client.destroy();
      const { id, method, threadId, params } = request;
      const hasThread = isApiValue("ThreadId", threadId);
      if (method === "notifications/cancelled") {
        calls.get(params?.requestId)?.abort();
        return;
      }
      if (method === "tools/list") {
        send(client, { id, tools: hasThread ? [...entries.values()].map((entry) => entry.descriptor) : [] });
        return;
      }
      const entry = entries.get(params?.name);
      if (!hasThread || typeof params?.name !== "string" || !params.name || calls.has(id)) {
        send(client, { id, error: invalidInputError(hasThread ? "malformed_request" : "thread_context_missing") });
        return;
      }
      if (!entry) {
        send(client, { id, error: { code: "unavailable", reason: "not_assigned", target: { kind: "server", environmentId: environmentId() }, message: "This tool is not available on this server." } });
        return;
      }
      const abort = new AbortController();
      calls.set(id, abort);
      try {
        const outcome = await call(entry, threadId, params.arguments ?? {}, abort.signal);
        send(client, { id, ...outcome });
      } catch {
        send(client, { id, error: { code: "backend_failed", message: "The tool call failed." } });
      } finally {
        calls.delete(id);
      }
    });
  }

  async function reconcile() {
    if (stopped || !available || !published) return;
    if (entries.size && !server) {
      // The private Agent directory survives a crash, including a socket with no listener.
      if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) {
        const probe = createConnection(path);
        try {
          await once(probe, "connect");
          throw new Error("The Agent socket is already in use.");
        } catch (error) {
          if (error.code !== "ECONNREFUSED") throw error;
          unlinkSync(path);
        } finally {
          probe.destroy();
        }
      }
      const listener = createServer(accept).listen(path);
      await once(listener, "listening");
      server = listener;
    }
    if (published && available && !stopped) await serverSessions.reconcileToolEntry(transport, entries.size > 0);
  }
  function schedule() {
    clearTimeout(retry);
    queue = queue.then(reconcile).catch(() => {
      log("agent-tool-registration-failed", {});
      if (!stopped) retry = setTimeout(schedule, 5_000).unref();
    });
    return queue;
  }
  return {
    find({ plugin, tool }) {
      return [...entries.values()].find((entry) => entry.tool === tool && entry.plugin.pluginId === plugin.pluginId && entry.plugin.version === plugin.version);
    },
    cancelDiscovery() { discovery?.abort(); },
    discover(assignment, active, packages, workerHost) {
      discovery?.abort();
      discovery = new AbortController();
      const { signal } = discovery;
      let registered = false;
      discovering = discoverTools(assignment, active, packages, workerHost, log, {
        signal, previous: entries,
        publish: (list, pending) => {
          // Only the first answer with tools or the last answer without them needs a settings check.
          const known = list.size > 0 || pending === 0;
          const reconcile = known && (!registered || !list.size);
          registered = known;
          this.publish(new Map(list), known, reconcile);
        },
      }).catch(() => log("agent-tool-list-failed", { reason: "discovery_failed" }));
    },
    setAvailable(next) {
      if (next === available) return;
      available = next;
      if (published) return this.publish(published);
    },
    async remove() {
      discovery?.abort();
      await this.publish(new Map());
      if (!available) await serverSessions.reconcileToolEntry(transport, false).catch(() => log("agent-tool-removal-failed", {}));
    },
    publish(next, known = true, reconcile = true) {
      published = known ? next : undefined;
      const visible = available ? next : new Map();
      if (!isDeepStrictEqual(entries, visible)) {
        entries = visible;
        for (const client of clients) send(client, { changed: true });
      }
      if (reconcile) return schedule();
    },
    async close() {
      stopped = true;
      clearTimeout(retry);
      discovery?.abort();
      await discovering;
      await queue;
      for (const client of clients) client.destroy();
      server?.close();
    },
  };
}
