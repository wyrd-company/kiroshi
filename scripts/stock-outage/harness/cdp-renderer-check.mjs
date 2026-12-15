// Which DevTools calls does the page still answer?
const list = await (await fetch("http://127.0.0.1:9222/json/list")).json();
const target = list.find((t) => t.type === "page" && t.url.startsWith("t3code://app"));
console.log("target", target.url.slice(0, 80));
const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else if (m.method && !m.method.startsWith("Network.")) console.log("event", m.method, JSON.stringify(m.params).slice(0, 200)); });
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); setTimeout(() => resolve({ timeout: method }), 3000); });
for (const [m, p] of [["Page.getNavigationHistory"], ["Page.getFrameTree"], ["Runtime.evaluate", { expression: "1", awaitPromise: false }], ["Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 } }], ["Page.getLayoutMetrics"], ["DOM.getDocument", { depth: 1 }]]) {
  const r = await send(m, p);
  console.log(m, JSON.stringify(r).slice(0, 160));
}
ws.close();
