// Reads Chromium's network log (the `--log-net-log` switch) of a Desktop session. Desktop fetches
// every custom-frontend asset from the signing service with Electron's net.fetch, on Chromium's
// network stack, so the log names each fetch Desktop attempted, when, and how it ended, also while
// the service is down and also for fetches the window's DevTools do not show, such as a worker's
// script or an audio worklet's module.
import { readFileSync } from "node:fs";

/** The log's events and constants. A log still being written lacks its closing brackets. */
function parse(text) {
  const trimmed = text.trimEnd().replace(/,$/u, "");
  for (const candidate of [trimmed, `${trimmed}]}`, `${trimmed}\n]}`]) {
    try {
      return JSON.parse(candidate);
    } catch {}
  }
  // Cut back to the last complete event.
  const last = trimmed.lastIndexOf("},");
  return JSON.parse(`${trimmed.slice(0, last + 1)}]}`);
}

/**
 * The fetches to `origin` in the log, each `{ path, startMs, headersMs, endMs, netError, status }`,
 * with times in Unix milliseconds. `headersMs` is when the response headers arrived, or null.
 * `netError` is Chromium's error name, such as ERR_CONNECTION_REFUSED, or null; `status` is the HTTP
 * status when a response arrived.
 */
export function proxyFetches(text, origin) {
  const log = parse(text);
  const types = Object.fromEntries(Object.entries(log.constants.logEventTypes).map(([name, value]) => [value, name]));
  const errors = Object.fromEntries(Object.entries(log.constants.netError ?? {}).map(([name, value]) => [value, name]));
  const phases = log.constants.logEventPhase;
  const offset = Number(log.constants.timeTickOffset);
  const sources = new Map();
  for (const event of log.events ?? []) {
    const type = types[event.type];
    const id = event.source?.id;
    if (id === undefined) continue;
    const at = Number(event.time) + offset;
    if (type === "URL_REQUEST_START_JOB" && event.params?.url?.startsWith(origin)) {
      const entry = sources.get(id) ?? { path: null, startMs: at, headersMs: null, endMs: null, netError: null, status: null };
      entry.path ??= new URL(event.params.url).pathname;
      sources.set(id, entry);
    }
    const entry = sources.get(id);
    if (!entry) continue;
    if (type === "HTTP_TRANSACTION_READ_RESPONSE_HEADERS" && event.params?.headers) {
      const line = Array.isArray(event.params.headers) ? event.params.headers[0] : String(event.params.headers).split("\n")[0];
      entry.status = Number(/\s(\d{3})(?:\s|$)/u.exec(line ?? "")?.[1] ?? Number.NaN) || entry.status;
      entry.headersMs ??= at;
    }
    if (type === "REQUEST_ALIVE" && event.phase === phases.PHASE_END) {
      entry.endMs = at;
      const code = event.params?.net_error;
      if (code) entry.netError = errors[code] ?? `net error ${code}`;
    }
    if (event.params?.net_error && !entry.netError) entry.netError = errors[event.params.net_error] ?? `net error ${event.params.net_error}`;
  }
  return [...sources.values()].filter((entry) => entry.path);
}

export const readProxyFetches = (file, origin) => proxyFetches(readFileSync(file, "utf8"), origin);
