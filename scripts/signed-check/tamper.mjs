// A relay for the signed check's tampering part: forwards every request to the service and returns
// its signed responses, changing the bytes of the paths it is told to tamper with after the
// service signed them. Desktop must refuse those responses. It runs only in a disposable check.
//
//   node tamper.mjs <relay port> <service port>
// The control listener on <relay port> + 1 takes POST /tamper?path=<path> and POST /faithful.
import { createServer, request } from "node:http";

const [relayPort, servicePort] = process.argv.slice(2).map(Number);
const tampered = new Set();

createServer((incoming, outgoing) => {
  const path = (incoming.url ?? "/").split("?")[0];
  const forward = request({ host: "127.0.0.1", port: servicePort, method: incoming.method, path: incoming.url, headers: { ...incoming.headers, host: `127.0.0.1:${servicePort}` } }, (answer) => {
    if (!tampered.has(path) || path === "/@t3code/desktop-frontend") {
      outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(outgoing);
      return;
    }
    const chunks = [];
    answer.on("data", (chunk) => chunks.push(chunk));
    answer.on("end", () => {
      const body = Buffer.concat([Buffer.concat(chunks), Buffer.from("\n/* changed in transit */\n")]);
      outgoing.writeHead(answer.statusCode ?? 502, { ...answer.headers, "content-length": body.length });
      outgoing.end(body);
      process.stdout.write(`${new Date().toISOString()} tampered ${path}\n`);
    });
  });
  forward.on("error", () => outgoing.writeHead(502).end());
  incoming.pipe(forward);
}).listen(relayPort, "127.0.0.1");

createServer((incoming, outgoing) => {
  const url = new URL(incoming.url ?? "/", "http://control.invalid");
  if (url.pathname === "/tamper") tampered.add(url.searchParams.get("path"));
  if (url.pathname === "/faithful") tampered.clear();
  outgoing.end(`${JSON.stringify([...tampered])}\n`);
}).listen(relayPort + 1, "127.0.0.1");
