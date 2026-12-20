// Length-prefixed UTF-8 JSON framing over binary pipes between a worker owner and its disposable
// worker process. Each frame starts with a 4-byte unsigned big-endian byte length followed by that
// many UTF-8 JSON bytes. Enforcing `maxBytes` on the length header before allocating or buffering
// payload bytes ensures a hostile worker cannot exhaust owner memory by claiming an oversized frame.

const HEADER_BYTES = 4;
const decoder = new TextDecoder("utf-8", { fatal: true });

export class FrameError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FrameError";
    this.code = code;
  }
}

/**
 * Encodes a JSON value into a framed buffer, rejecting non-JSON values or payloads exceeding
 * `maxBytes`.
 */
export function encodeFrame(value, maxBytes) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new FrameError("not_json", "Message is not JSON-serializable.");
  }
  if (typeof json !== "string") {
    throw new FrameError("not_json", "Message is not JSON-serializable.");
  }
  const payload = Buffer.from(json, "utf8");
  if (payload.byteLength > maxBytes) {
    throw new FrameError("message_too_large", `Message byte length ${payload.byteLength} exceeds limit ${maxBytes}.`);
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.byteLength);
  frame.writeUInt32BE(payload.byteLength, 0);
  payload.copy(frame, HEADER_BYTES);
  return frame;
}

/** Writes one framed JSON message to a Node writable stream, respecting backpressure. */
export function writeFrame(stream, value, maxBytes) {
  const frame = encodeFrame(value, maxBytes);
  return new Promise((resolve, reject) => {
    if (stream.destroyed || !stream.writable) {
      reject(new FrameError("stream_closed", "Stream is closed."));
      return;
    }
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new FrameError("stream_closed", "Stream closed while writing frame."));
    };
    const cleanup = () => {
      stream.off("error", onError);
      stream.off("close", onClose);
    };
    stream.once("error", onError);
    stream.once("close", onClose);
    const ok = stream.write(frame, (error) => {
      cleanup();
      if (error) reject(error);
      else resolve();
    });
    if (!ok) {
      // Backpressure is handled by the write callback once flushed.
    }
  });
}

/**
 * Creates a bounded incremental reader for framed UTF-8 JSON messages from a Node readable stream.
 * Rejects immediately if a frame header declares a byte length above `maxBytes`, without buffering
 * the oversized payload.
 */
export function createFrameReader(stream, { maxBytes, onMessage, onError, onEnd }) {
  let buffer = Buffer.alloc(0);
  let expectedLength = null;
  let closed = false;

  const fail = (error) => {
    if (closed) return;
    closed = true;
    buffer = Buffer.alloc(0);
    cleanup();
    onError?.(error);
  };

  const onData = (chunk) => {
    if (closed) return;
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    while (!closed) {
      if (expectedLength === null) {
        if (buffer.length < HEADER_BYTES) return;
        const length = buffer.readUInt32BE(0);
        if (length === 0) {
          fail(new FrameError("empty_frame", "Received an empty frame."));
          return;
        }
        if (length > maxBytes) {
          fail(new FrameError("message_too_large", `Frame length ${length} exceeds limit ${maxBytes}.`));
          return;
        }
        expectedLength = length;
      }
      if (buffer.length < HEADER_BYTES + expectedLength) return;
      const payload = buffer.subarray(HEADER_BYTES, HEADER_BYTES + expectedLength);
      buffer = buffer.subarray(HEADER_BYTES + expectedLength);
      expectedLength = null;

      let decoded;
      try {
        const text = decoder.decode(payload);
        decoded = JSON.parse(text);
      } catch {
        fail(new FrameError("invalid_json", "Frame payload is not valid UTF-8 JSON."));
        return;
      }
      onMessage?.(decoded);
    }
  };

  const handleEnd = () => {
    if (closed) return;
    closed = true;
    const trailing = buffer.length > 0;
    buffer = Buffer.alloc(0);
    cleanup();
    if (trailing) onError?.(new FrameError("truncated_frame", "Stream ended mid-frame."));
    else onEnd?.();
  };

  const handleStreamError = (error) => {
    fail(error);
  };

  const cleanup = () => {
    stream.off("data", onData);
    stream.off("end", handleEnd);
    stream.off("error", handleStreamError);
  };

  stream.on("data", onData);
  stream.on("end", handleEnd);
  stream.on("error", handleStreamError);

  return {
    stop() {
      if (closed) return;
      closed = true;
      buffer = Buffer.alloc(0);
      cleanup();
    },
  };
}
