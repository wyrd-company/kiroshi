// Whether the bytes the service wrote on a connection reached the other end, from the kernel's view
// of each TCP connection. The send queue is what the service wrote and the peer has not yet
// acknowledged; it drops to zero once everything written arrived. Linux lists it for every
// connection in /proc/net/tcp and /proc/net/tcp6; elsewhere it is unknown.
import { readFile } from "node:fs/promises";
import { endianness } from "node:os";

const little = endianness() === "LE";

// /proc prints each 32-bit word of an address in the host's byte order.
function word(hex) {
  const bytes = hex.match(/../gu).map((pair) => Number.parseInt(pair, 16));
  return little ? bytes.reverse() : bytes;
}

/** An address as /proc lists it, in the form canonicalAddress gives. */
export function procAddress(hex) {
  if (hex.length === 8) return word(hex).join(".");
  const bytes = hex.match(/.{8}/gu).flatMap(word);
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255) return `::ffff:${bytes.slice(12).join(".")}`;
  const groups = [];
  for (let index = 0; index < 16; index += 2) groups.push(((bytes[index] << 8) | bytes[index + 1]).toString(16).padStart(4, "0"));
  return groups.join(":");
}

/**
 * A socket's address in one form: dotted IPv4, IPv4 mapped as ::ffff:a.b.c.d, or IPv6 as eight
 * four-digit groups.
 */
export function canonicalAddress(address) {
  const bare = String(address).split("%")[0].toLowerCase();
  if (!bare.includes(":") || /^::ffff:\d+\.\d+\.\d+\.\d+$/u.test(bare)) return bare;
  const [head, tail = ""] = bare.split("::");
  const left = head ? head.split(":") : [];
  const right = bare.includes("::") && tail ? tail.split(":") : [];
  const groups = bare.includes("::") ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return groups.map((group) => group.padStart(4, "0")).join(":");
}

/** The key the send queues are listed under: the local port, the remote address and the remote port. */
export const connectionKey = (localPort, remoteAddress, remotePort) => `${localPort} ${canonicalAddress(remoteAddress)} ${remotePort}`;

/**
 * The send queue in bytes of each established TCP connection in the service's network namespace
 * whose local port is in `localPorts`, by connectionKey, or null where the system does not list
 * them. The kernel writes a line for every connection, so the files are read off the event loop.
 */
export async function readSendQueues(localPorts) {
  const ports = [...localPorts].map((port) => `:${port.toString(16).toUpperCase().padStart(4, "0")} `);
  const texts = await Promise.all(["/proc/net/tcp", "/proc/net/tcp6"].map((file) => readFile(file, "utf8").catch(() => null)));
  if (texts.every((text) => text === null)) return null;
  const queues = new Map();
  for (const text of texts) {
    for (const line of text?.split("\n").slice(1) ?? []) {
      if (!ports.some((port) => line.includes(port))) continue;
      const fields = line.trim().split(/\s+/u);
      // sl local rem st tx_queue:rx_queue ...; 01 is an established connection.
      if (fields.length < 5 || fields[3] !== "01") continue;
      const localPortHex = fields[1].split(":")[1];
      const [remoteHex, remotePortHex] = fields[2].split(":");
      queues.set(connectionKey(Number.parseInt(localPortHex, 16), procAddress(remoteHex), Number.parseInt(remotePortHex, 16)), Number.parseInt(fields[4].split(":")[0], 16));
    }
  }
  return queues;
}
