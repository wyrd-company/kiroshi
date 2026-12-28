// A made-up OpenBao that answers what Kiroshi asks of KV version 2 as OpenBao 2.7.4 does: it goes on
// counting versions after a deletion, starts again after its metadata is deleted, refuses a `cas` that
// is not the latest version, and knows of a KV version 1 mount, `old`, beside the version 2 mount `kv`.
import { createServer } from "node:http";

export const OPENBAO_TOKEN = "made-up-openbao-token";

export async function startOpenBao() {
  const secrets = new Map(); // "<mount>/<path>" -> the data of each version, or null once deleted
  const held = (path) => secrets.get(path) ?? [];
  /** A version as a person entered it, without the ID that Kiroshi adds. */
  const entered = (data) => data && Object.fromEntries(Object.entries(data).filter(([key]) => key !== "kiroshi-write"));
  const bao = {
    requests: [],
    /** Whether a token may send a request. */
    allows: () => true,
    /** Set to "before" or "after" to lose the answer to a write, before or after it counts. */
    loseWrites: null,
    /** Runs before each request is answered. */
    onRequest: async () => {},
    /** Tokens that a login gave and that still work. */
    logins: new Set(),
    loginsMade: 0,
    versions: (path) => held(path).map(entered),
    latest: (path) => entered(held(path).at(-1) ?? null),
    /** What a person does in OpenBao. */
    write: (path, data) => secrets.set(path, [...held(path), data]),
    patch: (path, data) => bao.write(path, { ...held(path).at(-1), ...data }),
    deleteLatest: (path) => secrets.set(path, held(path).with(-1, null)),
    deleteMetadata: (path) => secrets.delete(path),
  };

  const answer = (method, url, body) => {
    const mount = /^\/v1\/sys\/internal\/ui\/mounts\/([^/]+)$/u.exec(url)?.[1];
    if (mount === "kv") return [200, { data: { type: "kv", options: { version: "2" } } }];
    if (mount === "old") return [200, { data: { type: "kv", options: {} } }];
    if (mount !== undefined) return [403, { errors: ["preflight capability check returned 403"] }];
    const [, area, path, asked] = /^\/v1\/kv\/(data|delete)\/([^?]+)(?:\?version=(\d+))?$/u.exec(url) ?? [];
    if (path === undefined) return [404, { errors: [`no handler for route "${url.slice(4)}". route entry not found.`] }];
    const key = `kv/${decodeURIComponent(path)}`;
    const versions = held(key);
    if (area === "delete") {
      secrets.set(key, versions.map((data, index) => (body.versions.includes(index + 1) ? null : data)));
      return [204];
    }
    if (method === "GET") {
      const version = Number(asked) || versions.length;
      const data = versions[version - 1];
      if (data === undefined) return [404, { errors: [] }];
      return [data === null ? 404 : 200, { data: { data, metadata: { version } } }];
    }
    if (body.options.cas !== versions.length) return [400, { errors: ["check-and-set parameter did not match the current version"] }];
    secrets.set(key, [...versions, body.data]);
    return [200, { data: { version: versions.length + 1 } }];
  };

  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const { method, url } = request;
    const token = request.headers["x-vault-token"];
    bao.requests.push(`${method} ${url}`);
    await bao.onRequest(method, url);
    const send = (status, body) => response.writeHead(status, { "Content-Type": "application/json" }).end(body && JSON.stringify(body));
    if (url === "/v1/auth/approle/login") {
      bao.loginsMade += 1;
      bao.logins.add(`login-${bao.loginsMade}`);
      return send(200, { auth: { client_token: `login-${bao.loginsMade}`, lease_duration: 3600 } });
    }
    if ((token !== OPENBAO_TOKEN && !bao.logins.has(token)) || !bao.allows(method, url)) return send(403, { errors: ["permission denied"] });
    const isWrite = method === "POST" && url.includes("/data/");
    if (isWrite && bao.loseWrites === "before") return request.socket.destroy();
    const answered = answer(method, url, text && JSON.parse(text));
    if (isWrite && bao.loseWrites === "after") return request.socket.destroy();
    return send(...answered);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  bao.address = `http://127.0.0.1:${server.address().port}`;
  bao.close = () => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  };
  return bao;
}
