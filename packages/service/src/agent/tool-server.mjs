// The command started by T3 Code knows its thread. Only the Agent knows which exports are active,
// on which server, at which pin. Keep one connection per command so it sees list changes too.
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { lstatSync, unlinkSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { isApiValue } from "@wyrd-company/kiroshi-service-contract";
import { invalidInputError } from "../runtime/errors.mjs";

export async function discoverTools(assignment, active, packages, workerHost, log) {
  const entries = new Map();
  for (const plugin of active) {
    const { pluginId, version } = plugin;
    const backend = packages.resolveBackend(pluginId, version);
    const settings = assignment.find((item) => item.pluginId === pluginId && item.version === version)?.toolSettings;
    if (settings === undefined || backend?.runtime !== "javascript" || backend.manifest.backend.backendContract !== "1.6" || !backend.manifest.uses.includes("agent.tools")) continue;
    const check = await workerHost.validateBackend({ pluginId, backend: backend.manifest.backend, packageDir: backend.packageDir, toolSettings: settings });
    if (!check.ok) {
      log("agent-tool-list-failed", { pluginId, version, reason: check.reason });
      continue;
    }
    const short = pluginId.split(".").at(-1);
    const shared = active.some((item) => item.pluginId !== pluginId && item.pluginId.split(".").at(-1) === short);
    const prefix = shared ? pluginId.replaceAll(".", "_") : short;
    for (const declaration of check.details.tools) {
      const name = `${prefix}_${declaration.name}`;
      if (!/^[A-Za-z0-9_-]{1,64}$/u.test(name)) {
        log("agent-tool-name-too-long", { name, pluginId });
        continue;
      }
      entries.set(name, { plugin, tool: declaration.name, settings, descriptor: { ...declaration, name } });
    }
  }
  return entries;
}

export function createToolServer({ state, serverSessions, call, log }) {
  const path = join(state, "tools.sock");
  const transport = { type: "stdio", command: process.execPath, args: [fileURLToPath(new URL("./tool-command.mjs", import.meta.url)), path] };
  const clients = new Set();
  let entries = new Map();
  let available = false;
  let published = new Map();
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
    createInterface({ input: client }).on("line", async (line) => {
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
      if (!hasThread || !entry || calls.has(id)) {
        send(client, { id, error: invalidInputError(hasThread ? "malformed_request" : "thread_context_missing") });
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
    if (stopped || !available) return;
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
    await serverSessions.reconcileToolEntry(transport, entries.size > 0);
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
    setAvailable(next) {
      if (next === available) return;
      available = next;
      if (published) return this.publish(published);
    },
    async remove() {
      await this.publish(new Map());
      if (!available) await serverSessions.reconcileToolEntry(transport, false).catch(() => log("agent-tool-removal-failed", {}));
    },
    publish(next) {
      published = next;
      entries = available ? next : new Map();
      for (const client of clients) send(client, { changed: true });
      return schedule();
    },
    async close() {
      stopped = true;
      clearTimeout(retry);
      await queue;
      for (const client of clients) client.destroy();
      server?.close();
    },
  };
}
