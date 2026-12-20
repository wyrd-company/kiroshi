#!/usr/bin/env node
// Minimal pure-Node HTTP + RFC 6455 WebSocket synthetic T3 Code server compatible with
// `@wyrd-company/t3code-lib` 0.11.0 (descriptor, single-use pairing token exchange, DPoP session
// state, websocket ticket, and `server.getConfig` RPC). Uses zero third-party dependencies so it
// can run directly inside clean `node:26.14.0-bookworm-slim` containers during packaging checks.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function parseWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let cursor = offset + 2;
    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;
    let payload = Buffer.from(buffer.subarray(cursor + maskLen, cursor + maskLen + payloadLen));
    if (masked) {
      const mask = buffer.subarray(cursor, cursor + 4);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
    }
    frames.push({ opcode, payload });
    offset = cursor + maskLen + payloadLen;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/** Starts a synthetic T3 Code HTTP + WebSocket server bound to `host:port`. */
export async function startSyntheticT3Server({
  environmentId,
  label = "Synthetic T3 Server",
  host = "127.0.0.1",
  port = 0,
  initialTokens = [],
  stateFile = null,
} = {}) {
  const validTokens = new Set(initialTokens);
  const sessions = new Map(); // accessToken -> { sessionId, expiresAt }
  if (stateFile && existsSync(stateFile)) {
    try {
      const saved = JSON.parse(readFileSync(stateFile, "utf8"));
      for (const [k, v] of Object.entries(saved.sessions ?? {})) sessions.set(k, v);
    } catch {}
  }
  const persistSessions = () => {
    if (!stateFile) return;
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ sessions: Object.fromEntries(sessions) }));
  };
  const tickets = new Set();

  const authDescriptor = {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["dpop-access-token", "bearer-access-token"],
    sessionCookieName: "t3_session",
  };

  const envDescriptor = {
    environmentId,
    label,
    platform: { os: process.platform, arch: process.arch },
    serverVersion: "0.1.17",
    capabilities: {},
  };

  const serverConfig = {
    environment: envDescriptor,
    auth: authDescriptor,
    cwd: "/workspace",
    hostname: "synthetic-t3",
    keybindingsConfigPath: "/workspace/.t3/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {},
    settings: {},
  };

  const extractToken = (req) => {
    const auth = req.headers.authorization ?? "";
    const match = /^(?:DPoP|Bearer)\s+(.+)$/iu.exec(auth.trim());
    return match ? match[1].trim() : null;
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const json = (status, body) =>
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));

    if (req.method === "GET" && url.pathname === "/.well-known/t3/environment") {
      return json(200, envDescriptor);
    }

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        const subjectToken = params.get("subject_token") ?? "";
        const grantType = params.get("subject_token_type") ?? "";
        if (grantType === "urn:t3:params:oauth:token-type:environment-bootstrap") {
          if (!validTokens.delete(subjectToken)) {
            return json(401, { code: "auth_invalid", reason: "invalid_pairing_token" });
          }
          const accessToken = `t3-tok-${randomUUID()}`;
          const expiresAt = new Date(Date.now() + 3600_000).toISOString();
          sessions.set(accessToken, { sessionId: `sess-${randomUUID()}`, expiresAt });
          persistSessions();
          return json(200, {
            access_token: accessToken,
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: req.headers.dpop ? "DPoP" : "Bearer",
            expires_in: 3600,
            scope: "orchestration:read orchestration:operate",
          });
        }
        if (grantType === "urn:ietf:params:oauth:token-type:access_token" && sessions.has(subjectToken)) {
          const prev = sessions.get(subjectToken);
          const nextToken = `t3-tok-${randomUUID()}`;
          const expiresAt = new Date(Date.now() + 3600_000).toISOString();
          sessions.set(nextToken, { sessionId: prev.sessionId, expiresAt });
          persistSessions();
          return json(200, {
            access_token: nextToken,
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "DPoP",
            expires_in: 3600,
            scope: "orchestration:read orchestration:operate",
          });
        }
        return json(401, { code: "auth_invalid", reason: "invalid_token" });
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/auth/session") {
      const tok = extractToken(req);
      const sess = tok ? sessions.get(tok) : null;
      if (!sess) {
        return json(200, { authenticated: false, auth: authDescriptor });
      }
      return json(200, {
        authenticated: true,
        auth: authDescriptor,
        scopes: ["orchestration:read", "orchestration:operate"],
        permissions: ["orchestration:read", "orchestration:operate"],
        sessionMethod: "dpop-access-token",
        sessionId: sess.sessionId,
        expiresAt: sess.expiresAt,
      });
    }

    if (req.method === "POST" && (url.pathname === "/api/auth/websocket-ticket" || url.pathname === "/api/auth/websocket-ticket/rpc")) {
      const tok = extractToken(req);
      if (!tok || !sessions.has(tok)) {
        return json(401, { code: "auth_invalid", reason: "invalid_token" });
      }
      const ticket = `wst-${randomUUID()}`;
      tickets.add(ticket);
      return json(200, { ticket, expiresAt: new Date(Date.now() + 300_000).toISOString() });
    }

    return json(404, { error: "not_found" });
  });

  const sockets = new Set();
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const ticket = url.searchParams.get("wsTicket") ?? url.searchParams.get("ticket");
    const tok = extractToken(req);
    const okTicket = ticket && tickets.delete(ticket);
    const okTok = tok && sessions.has(tok);
    if (url.pathname !== "/ws" || (!okTicket && !okTok)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}${WS_MAGIC}`).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    let buf = Buffer.alloc(0);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => sockets.delete(socket));
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { frames, rest } = parseWsFrames(buf);
      buf = Buffer.from(rest);
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
          return;
        }
        if (frame.opcode === 0x9) {
          socket.write(encodeWsFrame(0x0a, frame.payload));
          continue;
        }
        if (frame.opcode !== 0x1) continue;
        let msg;
        try {
          msg = JSON.parse(frame.payload.toString("utf8"));
        } catch {
          continue;
        }
        const items = Array.isArray(msg) ? msg : [msg];
        for (const item of items) {
          if (item?._tag === "Ping") {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ _tag: "Pong" }), "utf8")));
          } else if (item?._tag === "Request" && item.tag === "server.getConfig") {
            const reply = {
              _tag: "Exit",
              requestId: String(item.id),
              exit: { _tag: "Success", value: serverConfig },
            };
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(reply), "utf8")));
          }
        }
      }
    });
  });

  await new Promise((done) => server.listen(port, host, done));
  const actualPort = server.address().port;
  const baseUrl = `http://${host}:${actualPort}`;
  return {
    url: baseUrl,
    port: actualPort,
    environmentId,
    mintPairingLink(token = `pair-${randomUUID()}`) {
      validTokens.add(token);
      return `${baseUrl}/pair#token=${token}`;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((done) => server.close(() => done()));
    },
  };
}

/**
 * Writes a synthetic stateful JS plugin (`example.memo@1.0.0`) with operation `example.memo/v1/kv`
 * using `state.read` and `state.write`, suitable for verifying paired plugin execution and retained
 * state across npm restart, container image replacement, and Dev Container Feature rebuild.
 */
export function writeSyntheticMemoPlugin(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({
      name: "@example/memo",
      version: "1.0.0",
      type: "module",
      kiroshi: {
        pluginId: "example.memo",
        hostApi: "^1.0.0",
        access: { required: ["state.read", "state.write"] },
        backend: {
          runtime: "javascript",
          module: "backend.mjs",
          backendContract: "1.0",
          operations: [
            {
              name: "example.memo/v1/kv",
              input: {
                type: "object",
                properties: {
                  key: { type: "string" },
                  value: { type: "string" },
                },
                required: ["key"],
              },
              result: { type: "object" },
              access: ["state.read", "state.write"],
              thread: "none",
            },
          ],
        },
      },
    }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, "backend.mjs"),
    `let currentKey = "";
let pendingValue = null;
export function invoke(msg) {
  currentKey = msg.input.key;
  if (typeof msg.input.value === "string") {
    pendingValue = msg.input.value;
    return [1, { operation: "state.write", input: { key: currentKey, value: pendingValue } }];
  }
  pendingValue = null;
  return [1, { operation: "state.read", input: { key: currentKey } }];
}
export function resume(outcome) {
  if (outcome && outcome.error) return [0, { error: outcome.error }];
  if (pendingValue !== null) {
    return [0, { key: currentKey, value: pendingValue, written: true }];
  }
  return [0, { key: currentKey, exists: Boolean(outcome.result?.exists), value: outcome.result?.value ?? null }];
}
`,
  );
  return dir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      "env-id": { type: "string" },
      label: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      token: { type: "string", multiple: true },
      "state-file": { type: "string" },
    },
  });
  const srv = await startSyntheticT3Server({
    environmentId: values["env-id"] ?? "env-synthetic-1",
    label: values.label ?? "Synthetic T3 Server",
    host: values.host ?? "127.0.0.1",
    port: Number(values.port ?? 3773),
    initialTokens: values.token ?? [],
    stateFile: values["state-file"] ?? null,
  });
  process.stdout.write(`${JSON.stringify({ ready: true, url: srv.url, environmentId: srv.environmentId })}\n`);
}
