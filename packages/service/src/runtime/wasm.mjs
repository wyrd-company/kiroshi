// WebAssembly backend contract 1.0 validator and adapter.
//
// Enforces the plugin host design's `wasm-adapter` and `wasm-messages` rules:
// - Core Wasm modules with ZERO imports.
// - Exactly one exported 32-bit linear memory named `memory`, with an explicit maximum that does
//   not exceed the per-invocation memory limit (`maxMemoryBytes`).
// - Exported functions `alloc(i32) -> i32`, `invoke(i32, i32) -> i32`, `resume(i32, i32) -> i32`.
// - Every input buffer, 12-byte little-endian reply record (`[tag, offset, length]`), and reply
//   buffer is bounds-checked against current `memory.buffer.byteLength` and `maxMessageBytes`
//   without 32-bit integer wrap-around, and the reply is copied before any reentry.

export const WASM_PAGE_BYTES = 65_536;
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const WASM_VERSION = [0x01, 0x00, 0x00, 0x00];
const VALTYPE_I32 = 0x7f;
const decoder = new TextDecoder("utf-8", { fatal: true });

export class WasmContractError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "WasmContractError";
    this.code = code;
  }
}

class BinaryReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  get remaining() {
    return this.bytes.length - this.offset;
  }

  readByte() {
    if (this.offset >= this.bytes.length) throw new WasmContractError("invalid_module", "Unexpected end of WebAssembly module.");
    return this.bytes[this.offset++];
  }

  readBytes(count) {
    if (count < 0 || count > this.remaining) throw new WasmContractError("invalid_module", "Unexpected end of WebAssembly module.");
    const slice = this.bytes.subarray(this.offset, this.offset + count);
    this.offset += count;
    return slice;
  }

  readVarUint32() {
    let result = 0;
    let shift = 0;
    for (let i = 0; i < 5; i += 1) {
      const byte = this.readByte();
      if (i === 4 && (byte & 0xf0) !== 0) {
        throw new WasmContractError("invalid_module", "Invalid LEB128 uint32 in WebAssembly module.");
      }
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
    throw new WasmContractError("invalid_module", "Invalid LEB128 uint32 in WebAssembly module.");
  }

  readVarUint64() {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i += 1) {
      const byte = this.readByte();
      if (i === 9 && (byte & 0xfe) !== 0) {
        throw new WasmContractError("invalid_module", "Invalid LEB128 uint64 in WebAssembly module.");
      }
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new WasmContractError("invalid_module", "Invalid LEB128 uint64 in WebAssembly module.");
  }

  readName() {
    const length = this.readVarUint32();
    const slice = this.readBytes(length);
    try {
      return decoder.decode(slice);
    } catch {
      throw new WasmContractError("invalid_module", "Invalid UTF-8 name in WebAssembly module.");
    }
  }
}

function signatureEquals(signature, params, results) {
  if (!signature) return false;
  if (signature.params.length !== params.length || signature.results.length !== results.length) return false;
  return signature.params.every((value, index) => value === params[index]) && signature.results.every((value, index) => value === results[index]);
}

/**
 * Parses a core WebAssembly binary and validates its imports, 32-bit linear memory maximum, and
 * exported `memory`, `alloc`, `invoke` and `resume` signatures before compilation or instantiation.
 */
export function inspectWasmModule(inputBytes, { maxMemoryBytes }) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  if (bytes.length < 8) {
    throw new WasmContractError("invalid_module", "WebAssembly module is too short.");
  }
  for (let i = 0; i < 4; i += 1) {
    if (bytes[i] !== WASM_MAGIC[i]) throw new WasmContractError("invalid_module", "Invalid WebAssembly magic header.");
    if (bytes[4 + i] !== WASM_VERSION[i]) throw new WasmContractError("invalid_module", "Unsupported WebAssembly binary version.");
  }

  const reader = new BinaryReader(bytes);
  reader.offset = 8;

  const types = [];
  const functionTypeIndices = [];
  const memories = [];
  const exportsList = [];
  let importCount = 0;

  while (reader.remaining > 0) {
    const sectionId = reader.readByte();
    const sectionSize = reader.readVarUint32();
    const sectionBytes = reader.readBytes(sectionSize);
    const section = new BinaryReader(sectionBytes);

    if (sectionId === 1) {
      // Type section
      const count = section.readVarUint32();
      for (let i = 0; i < count; i += 1) {
        const form = section.readByte();
        if (form !== 0x60) {
          throw new WasmContractError("invalid_module", "Unsupported non-function type entry in WebAssembly type section.");
        }
        const paramCount = section.readVarUint32();
        const params = [];
        for (let p = 0; p < paramCount; p += 1) params.push(section.readByte());
        const resultCount = section.readVarUint32();
        const results = [];
        for (let r = 0; r < resultCount; r += 1) results.push(section.readByte());
        types.push({ params, results });
      }
    } else if (sectionId === 2) {
      // Import section
      importCount = section.readVarUint32();
      if (importCount > 0) {
        throw new WasmContractError("unexpected_imports", "WebAssembly backends must not declare imports.");
      }
    } else if (sectionId === 3) {
      // Function section
      const count = section.readVarUint32();
      for (let i = 0; i < count; i += 1) {
        functionTypeIndices.push(section.readVarUint32());
      }
    } else if (sectionId === 5) {
      // Memory section
      const count = section.readVarUint32();
      for (let i = 0; i < count; i += 1) {
        const flags = section.readByte();
        const hasMax = (flags & 0x01) !== 0;
        const isShared = (flags & 0x02) !== 0;
        const isMemory64 = (flags & 0x04) !== 0;
        if ((flags & ~0x07) !== 0) {
          throw new WasmContractError("invalid_module", "Unsupported WebAssembly memory flags.");
        }
        if (isMemory64) {
          throw new WasmContractError("invalid_memory", "WebAssembly backend memory must be 32-bit.");
        }
        if (isShared) {
          throw new WasmContractError("invalid_memory", "WebAssembly backend memory must not be shared.");
        }
        const initialPages = isMemory64 ? Number(section.readVarUint64()) : section.readVarUint32();
        const maximumPages = hasMax ? (isMemory64 ? Number(section.readVarUint64()) : section.readVarUint32()) : null;
        memories.push({ initialPages, maximumPages, hasMax });
      }
    } else if (sectionId === 7) {
      // Export section
      const count = section.readVarUint32();
      for (let i = 0; i < count; i += 1) {
        const name = section.readName();
        const kind = section.readByte();
        const index = section.readVarUint32();
        exportsList.push({ name, kind, index });
      }
    }
  }

  if (importCount > 0) {
    throw new WasmContractError("unexpected_imports", "WebAssembly backends must not declare imports.");
  }

  if (memories.length !== 1) {
    throw new WasmContractError("invalid_memory", "WebAssembly backend must declare exactly one 32-bit linear memory.");
  }

  const exportedMemories = exportsList.filter((entry) => entry.kind === 2);
  if (exportedMemories.length !== 1 || exportedMemories[0].name !== "memory") {
    throw new WasmContractError("invalid_memory", "WebAssembly backend must export exactly one 32-bit linear memory named `memory`.");
  }
  const memoryIndex = exportedMemories[0].index;
  const memoryInfo = memories[memoryIndex];
  if (!memoryInfo) {
    throw new WasmContractError("invalid_memory", "Exported `memory` index is out of range.");
  }
  if (!memoryInfo.hasMax || memoryInfo.maximumPages === null) {
    throw new WasmContractError("missing_memory_max", "WebAssembly backend memory must declare a maximum page count.");
  }
  if (memoryInfo.initialPages > memoryInfo.maximumPages) {
    throw new WasmContractError("invalid_memory", "WebAssembly backend memory initial size exceeds maximum.");
  }
  const maximumBytes = memoryInfo.maximumPages * WASM_PAGE_BYTES;
  if (maximumBytes > maxMemoryBytes) {
    throw new WasmContractError(
      "memory_limit_exceeded",
      `WebAssembly backend maximum memory (${maximumBytes} bytes) exceeds limit (${maxMemoryBytes} bytes).`,
    );
  }

  const exportedFunctions = new Map(exportsList.filter((entry) => entry.kind === 0).map((entry) => [entry.name, entry.index]));
  const checkExportedFunction = (name, expectedParams, expectedResults) => {
    const fnIndex = exportedFunctions.get(name);
    if (fnIndex === undefined) {
      throw new WasmContractError("missing_export", `WebAssembly backend is missing required export \`${name}\`.`);
    }
    const typeIndex = functionTypeIndices[fnIndex];
    const signature = types[typeIndex];
    if (!signatureEquals(signature, expectedParams, expectedResults)) {
      throw new WasmContractError("invalid_signature", `WebAssembly backend export \`${name}\` has an incompatible signature.`);
    }
  };

  checkExportedFunction("alloc", [VALTYPE_I32], [VALTYPE_I32]);
  checkExportedFunction("invoke", [VALTYPE_I32, VALTYPE_I32], [VALTYPE_I32]);
  checkExportedFunction("resume", [VALTYPE_I32, VALTYPE_I32], [VALTYPE_I32]);

  return {
    initialPages: memoryInfo.initialPages,
    maximumPages: memoryInfo.maximumPages,
    initialBytes: memoryInfo.initialPages * WASM_PAGE_BYTES,
    maximumBytes,
  };
}

/**
 * Compiles, validates, and instantiates a WebAssembly backend module, returning `{ details, step }`.
 * `step(name, message)` enforces message size limits, memory bounds (without 32-bit overflow),
 * copy-before-reentry, fatal UTF-8 decoding, and strict JSON parsing.
 */
export async function createWasmAdapter(inputBytes, { maxMemoryBytes, maxMessageBytes }) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const details = inspectWasmModule(bytes, { maxMemoryBytes });

  let module;
  try {
    module = await WebAssembly.compile(bytes);
  } catch {
    throw new WasmContractError("invalid_module", "WebAssembly module failed compilation.");
  }

  if (WebAssembly.Module.imports(module).length !== 0) {
    throw new WasmContractError("unexpected_imports", "WebAssembly backends must not declare imports.");
  }

  let instance;
  try {
    instance = await WebAssembly.instantiate(module, {});
  } catch (cause) {
    throw new WasmContractError("backend_failed", "WebAssembly module trapped during instantiation.", { cause });
  }

  const exports = instance.exports;
  if (!(exports.memory instanceof WebAssembly.Memory) || typeof exports.alloc !== "function" || typeof exports.invoke !== "function" || typeof exports.resume !== "function") {
    throw new WasmContractError("missing_export", "WebAssembly module does not expose required contract exports.");
  }

  const withinBounds = (offset, length, byteLength) => offset >= 0 && length >= 0 && offset <= byteLength && length <= byteLength - offset;

  function step(stepName, message) {
    let encoded;
    try {
      const json = JSON.stringify(message);
      if (typeof json !== "string") throw new Error("not_json");
      encoded = Buffer.from(json, "utf8");
    } catch {
      throw new WasmContractError("invalid_reply", "Step message is not valid JSON.");
    }
    if (encoded.byteLength > maxMessageBytes) {
      throw new WasmContractError("invalid_reply", "Step message exceeds the message byte limit.");
    }

    let inputOffset;
    try {
      inputOffset = exports.alloc(encoded.byteLength) >>> 0;
    } catch (cause) {
      throw new WasmContractError("backend_failed", "WebAssembly backend trapped during allocation.", { cause });
    }

    const memBefore = exports.memory.buffer;
    if (!withinBounds(inputOffset, encoded.byteLength, memBefore.byteLength)) {
      throw new WasmContractError("invalid_reply", "WebAssembly backend returned an out-of-bounds allocation offset.");
    }
    new Uint8Array(memBefore, inputOffset, encoded.byteLength).set(encoded);

    let recordAddress;
    try {
      recordAddress = exports[stepName](inputOffset, encoded.byteLength) >>> 0;
    } catch (cause) {
      throw new WasmContractError("backend_failed", "WebAssembly backend trapped during execution.", { cause });
    }

    // Re-read memory.buffer in case the guest grew linear memory during the step call.
    const memAfter = exports.memory.buffer;
    if (!withinBounds(recordAddress, 12, memAfter.byteLength)) {
      throw new WasmContractError("invalid_reply", "WebAssembly backend returned an out-of-bounds reply record.");
    }

    const record = new DataView(memAfter, recordAddress, 12);
    const tag = record.getUint32(0, true);
    const payloadOffset = record.getUint32(4, true);
    const payloadLength = record.getUint32(8, true);

    if (payloadLength > maxMessageBytes) {
      throw new WasmContractError("invalid_reply", "WebAssembly backend reply exceeds the message byte limit.");
    }
    if (!withinBounds(payloadOffset, payloadLength, memAfter.byteLength)) {
      throw new WasmContractError("invalid_reply", "WebAssembly backend returned an out-of-bounds reply payload.");
    }

    // Copy reply bytes out of guest linear memory before any reentry.
    const replyBytes = new Uint8Array(memAfter, payloadOffset, payloadLength).slice();
    let payload;
    try {
      const text = decoder.decode(replyBytes);
      payload = JSON.parse(text);
    } catch {
      throw new WasmContractError("invalid_reply", "WebAssembly backend reply is not valid UTF-8 JSON.");
    }

    return [tag, payload];
  }

  return { details, step };
}
