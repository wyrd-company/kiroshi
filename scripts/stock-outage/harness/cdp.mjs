#!/usr/bin/env node
// Read-only Chrome DevTools Protocol helper for the private Desktop instance.
//   node cdp.mjs targets
//   node cdp.mjs eval '<expression>' [targetUrlPrefix]
//   node cdp.mjs rect '<css selector>' [targetUrlPrefix]   -> screen x y of the element centre
//   node cdp.mjs state                                      -> route, title, composer draft, body excerpt
//   node cdp.mjs watch <logfile>                            -> append navigation and failed requests until killed
// It never sends input; xdotool supplies every user action.
import * as fs from "node:fs";

const PORT = process.env.CDP_PORT ?? "9222";
const base = `http://127.0.0.1:${PORT}`;
const now = () => new Date().toISOString();

async function targets() {
  const response = await fetch(`${base}/json/list`);
  return response.json();
}

async function pageTarget(prefix) {
  const list = await targets();
  const pages = list.filter((t) => t.type === "page");
  const match = prefix
    ? pages.find((t) => t.url.startsWith(prefix))
    : (pages.find((t) => t.url.startsWith("t3code://app")) ?? pages[0]);
  if (!match) throw new Error(`no page target${prefix ? ` for ${prefix}` : ""}`);
  return match;
}

function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    } else if (message.method) {
      for (const listener of listeners) listener(message);
    }
  });
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  return {
    opened,
    ws,
    on: (listener) => listeners.push(listener),
    send: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const messageId = ++id;
        pending.set(messageId, { resolve, reject });
        ws.send(JSON.stringify({ id: messageId, method, params }));
      }),
  };
}

async function evaluate(expression, prefix) {
  const target = await pageTarget(prefix);
  const session = connect(target);
  await session.opened;
  const result = await session.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  session.ws.close();
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

const STATE = `(() => {
  const composer = document.querySelector('[contenteditable="true"], textarea');
  const text = (document.body?.innerText ?? '').replace(/\\s+/g, ' ').trim();
  return {
    at: new Date().toISOString(),
    href: location.href,
    title: document.title,
    composer: composer ? (composer.value ?? composer.innerText).trim() : null,
    body: text.slice(0, 600),
  };
})()`;

const [command, ...args] = process.argv.slice(2);
if (command === "targets") {
  for (const t of await targets()) console.log([t.type, t.title, t.url].join("\t"));
} else if (command === "eval") {
  console.log(JSON.stringify(await evaluate(args[0], args[1]), null, 2));
} else if (command === "state") {
  console.log(JSON.stringify(await evaluate(STATE, args[0]), null, 2));
} else if (command === "rect") {
  const value = await evaluate(
    `(() => { const el = document.querySelector(${JSON.stringify(args[0])}); if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, ih: innerHeight, iw: innerWidth, sx: screenX, sy: screenY }; })()`,
    args[1],
  );
  console.log(JSON.stringify(value));
} else if (command === "watch") {
  const log = fs.createWriteStream(args[0], { flags: "a" });
  const write = (entry) => log.write(JSON.stringify({ at: now(), ...entry }) + "\n");
  const attached = new Set();
  const attach = async () => {
    for (const target of await targets()) {
      if (target.type !== "page" || attached.has(target.id)) continue;
      attached.add(target.id);
      const session = connect(target);
      await session.opened;
      write({ event: "attached", target: target.url });
      session.ws.addEventListener("close", () => {
        attached.delete(target.id);
        write({ event: "detached", target: target.url });
      });
      session.on((message) => {
        const p = message.params ?? {};
        switch (message.method) {
          case "Page.frameNavigated":
            if (!p.frame.parentId) write({ event: "navigated", url: p.frame.url });
            break;
          case "Page.loadEventFired":
            write({ event: "load" });
            break;
          case "Page.frameRequestedNavigation":
            write({ event: "navigation-requested", url: p.url, reason: p.reason, disposition: p.disposition });
            break;
          case "Network.requestWillBeSent":
            if (p.type === "Document") write({ event: "document-request", url: p.request.url, initiator: p.initiator?.type });
            break;
          case "Network.responseReceived":
            if (p.type === "Document" || p.response.status >= 400)
              write({ event: "response", type: p.type, status: p.response.status, url: p.response.url });
            break;
          case "Network.loadingFailed":
            write({ event: "failed", type: p.type, error: p.errorText, canceled: p.canceled });
            break;
          case "Runtime.consoleAPICalled":
            write({ event: "console", level: p.type, text: p.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 400) });
            break;
          case "Runtime.exceptionThrown":
            write({ event: "exception", text: (p.exceptionDetails.exception?.description ?? p.exceptionDetails.text ?? "").slice(0, 400) });
            break;
          case "Log.entryAdded":
            write({ event: "log", level: p.entry.level, text: (p.entry.text ?? "").slice(0, 400), url: p.entry.url });
            break;
        }
      });
      for (const domain of ["Page", "Network", "Runtime", "Log"]) await session.send(`${domain}.enable`);
    }
  };
  for (;;) {
    try {
      await attach();
    } catch (error) {
      write({ event: "watch-error", error: String(error) });
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
} else {
  console.error("usage: cdp.mjs targets|eval|state|rect|watch");
  process.exit(2);
}
