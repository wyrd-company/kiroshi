// T3 Code starts this command for a thread. The model supplies only a tool name and arguments.
// The private socket stays local to the Agent. Reconnect without replaying any call.
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const threadId = process.env.T3CODE_THREAD_ID;
const pending = new Map();
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const changed = () => write({ method: "notifications/tools/list_changed" });
const answer = ({ id, tools, error, result }) => {
  if (tools) return write({ id, result: { tools } });
  const text = error ? JSON.stringify(error) : typeof result === "string" ? result : JSON.stringify(result);
  write({ id, result: { content: [{ type: "text", text }], ...(error && { isError: true }) } });
};
const unavailable = (id, method, interrupted = false) => answer(method === "tools/list" ? { id, tools: [] } : {
  id, error: interrupted ? { code: "interrupted", reason: "connection_lost", message: "The Kiroshi Agent disconnected." }
    : { code: "unavailable", reason: "server_unavailable", message: "The Kiroshi Agent is offline." },
});

let socket;
let connecting;
const initial = Promise.withResolvers();
let initialized = false;
let closed = false;
let retry;
function connect() {
  const client = createConnection(process.argv[2]);
  connecting = client;
  client.on("connect", () => {
    if (closed) return client.destroy();
    initial.resolve();
    socket = client;
    if (initialized) changed();
  });
  client.on("error", () => client.destroy());
  client.on("close", () => {
    initial.resolve();
    socket = undefined;
    for (const [id, method] of pending) unavailable(id, method, true);
    pending.clear();
    if (!closed) retry = setTimeout(connect, 1_000);
  });
  createInterface({ input: client }).on("error", () => client.destroy()).on("line", (line) => {
    const reply = JSON.parse(line);
    if (reply.changed) {
      if (initialized) changed();
    } else if (pending.delete(reply.id)) answer(reply);
  });
}
connect();
const input = createInterface({ input: process.stdin });
input.on("close", () => {
  closed = true;
  clearTimeout(retry);
  connecting?.destroy();
});
input.on("line", async (line) => {
  let rpc;
  try { rpc = JSON.parse(line); } catch { return write({ id: null, error: { code: -32700, message: "Parse error" } }); }
  const { id, method, params } = rpc ?? {};
  if (method === "notifications/initialized") initialized = true;
  if (method === "notifications/cancelled") {
    pending.delete(params?.requestId);
    socket?.write(JSON.stringify({ method, params }) + "\n");
  }
  if (id === undefined) return;
  if (method === "initialize") return write({ id, result: {
    protocolVersion: params?.protocolVersion ?? "2025-03-26",
    serverInfo: { name: "kiroshi", version: "1.0.0" },
    capabilities: { tools: { listChanged: true } },
  } });
  if (method === "ping") return write({ id, result: {} });
  if (method !== "tools/list" && method !== "tools/call") return write({ id, error: { code: -32601, message: "Method not found" } });
  await initial.promise;
  if (!socket) return unavailable(id, method);
  pending.set(id, method);
  socket.write(JSON.stringify({ id, method, threadId, params }) + "\n");
});
