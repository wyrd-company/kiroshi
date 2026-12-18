// A small Chrome DevTools Protocol driver for the extension check: launches Chrome for Testing
// headless with a disposable profile and drives one page, the way a user's system browser meets
// the identity provider and the service's callback.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Launches Chrome and resolves once its DevTools endpoint answers. */
export async function launchChrome({ chrome, port, profile, args = [], logFile }) {
  const child = spawn(chrome, ["--headless=new", `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage", ...args, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const errors = [];
  child.stderr.on("data", (chunk) => errors.push(chunk));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      return { child, version, stop: () => stop(child, logFile, errors) };
    } catch {
      await sleep(200);
    }
  }
  stop(child, logFile, errors);
  throw new Error(`Chrome did not start: ${Buffer.concat(errors).toString().slice(-2000)}`);
}

function stop(child, logFile, errors) {
  if (child.exitCode === null) child.kill("SIGTERM");
  if (logFile) writeFileSync(logFile, Buffer.concat(errors));
}

/** Opens a new tab and returns a driver for it. */
export async function openPage(port) {
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, reject) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let id = 0;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else for (const listener of listeners) listener(message);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      id += 1;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  await send("Page.enable");
  await send("Network.enable");
  // The status of every document the tab loads, by URL, so a check can read what the server answered.
  const documents = [];
  listeners.add((message) => {
    if (message.method === "Network.responseReceived" && message.params.type === "Document") documents.push({ url: message.params.response.url, status: message.params.response.status });
  });

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const page = {
    documents,
    evaluate,
    url: () => evaluate("location.href"),
    async navigate(url) {
      const loaded = new Promise((done) => {
        const listener = (message) => {
          if (message.method === "Page.loadEventFired") {
            listeners.delete(listener);
            done();
          }
        };
        listeners.add(listener);
      });
      await send("Page.navigate", { url });
      await Promise.race([loaded, sleep(15_000)]);
    },
    /** Waits until `expression` is truthy in the page, across navigations. */
    async waitFor(expression, ms = 15_000) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        try {
          const value = await evaluate(expression);
          if (value) return value;
        } catch {}
        await sleep(200);
      }
      throw new Error(`Timed out waiting for ${expression}`);
    },
    async screenshot(file) {
      const { data } = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(file, Buffer.from(data, "base64"));
    },
    close: () => socket.close(),
  };
  return page;
}
