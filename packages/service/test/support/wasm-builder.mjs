// Minimal WebAssembly binary encoder for deterministic, zero-dependency synthetic test fixtures.
// Builds valid core Wasm binaries (version 1) for both conformant backends and hostile failure cases
// (imports, missing max memory, over-limit max memory, bad signatures, traps, infinite loops,
// out-of-bounds alloc/record/payload, invalid UTF-8, oversized replies, host-op requests).

function encodeUleb128(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeSleb128(value) {
  const out = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

function encodeString(text) {
  const bytes = Array.from(Buffer.from(text, "utf8"));
  return [...encodeUleb128(bytes.length), ...bytes];
}

function section(id, content) {
  return [id, ...encodeUleb128(content.length), ...content];
}

function vec(items) {
  return [...encodeUleb128(items.length), ...items.flat()];
}

const I32 = 0x7f;
const OP = {
  UNREACHABLE: 0x00,
  LOOP: 0x03,
  END: 0x0b,
  BR: 0x0c,
  LOCAL_GET: 0x20,
  I32_STORE: 0x36,
  I32_CONST: 0x41,
  MEMORY_GROW: 0x40,
};

function i32Const(n) {
  return [OP.I32_CONST, ...encodeSleb128(n)];
}

function i32Store(addrExpr, valueExpr) {
  return [...addrExpr, ...valueExpr, OP.I32_STORE, 0x02, 0x00];
}

function funcBody(instructions) {
  const body = [0x00, ...instructions, OP.END]; // 0 local declarations
  return [...encodeUleb128(body.length), ...body];
}

/**
 * Builds a raw core Wasm binary with configurable types, imports, memories, functions, exports,
 * and active data segments.
 */
export function buildWasmModule({
  types = [
    { params: [I32], results: [I32] }, // type 0: alloc(i32) -> i32
    { params: [I32, I32], results: [I32] }, // type 1: invoke/resume(i32, i32) -> i32
  ],
  imports = [],
  functions = [],
  memories = [{ initial: 1, max: 2, shared: false, memory64: false }],
  exports = [],
  dataSegments = [],
}) {
  const bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

  if (types.length > 0) {
    bytes.push(
      ...section(
        1,
        vec(types.map((t) => [0x60, ...vec(t.params.map((p) => [p])), ...vec(t.results.map((r) => [r]))])),
      ),
    );
  }

  if (imports.length > 0) {
    bytes.push(
      ...section(
        2,
        vec(imports.map((imp) => [...encodeString(imp.module), ...encodeString(imp.name), imp.kind, ...encodeUleb128(imp.index)])),
      ),
    );
  }

  if (functions.length > 0) {
    bytes.push(...section(3, vec(functions.map((fn) => encodeUleb128(fn.typeIndex)))));
  }

  if (memories.length > 0) {
    bytes.push(
      ...section(
        5,
        vec(
          memories.map((mem) => {
            let flags = 0;
            if (mem.max !== null && mem.max !== undefined) flags |= 0x01;
            if (mem.shared) flags |= 0x02;
            if (mem.memory64) flags |= 0x04;
            return [flags, ...encodeUleb128(mem.initial), ...(mem.max !== null && mem.max !== undefined ? encodeUleb128(mem.max) : [])];
          }),
        ),
      ),
    );
  }

  if (exports.length > 0) {
    bytes.push(
      ...section(
        7,
        vec(exports.map((exp) => [...encodeString(exp.name), exp.kind, ...encodeUleb128(exp.index)])),
      ),
    );
  }

  if (functions.length > 0) {
    bytes.push(...section(10, vec(functions.map((fn) => funcBody(fn.body)))));
  }

  if (dataSegments.length > 0) {
    bytes.push(
      ...section(
        11,
        vec(
          dataSegments.map((seg) => [
            0x00, // active memory 0
            ...i32Const(seg.offset),
            OP.END,
            ...encodeUleb128(seg.bytes.length),
            ...seg.bytes,
          ]),
        ),
      ),
    );
  }

  return Buffer.from(bytes);
}

/**
 * Helper: builds a standard 3-export Wasm backend module (`memory`, `alloc`, `invoke`, `resume`).
 * `invokeBody` and `resumeBody` receive `(local 0 = offset, local 1 = length)` and return record addr.
 * Reply record lives at offset 16 (12 bytes); input buffer lives at offset 1024.
 */
export function buildContractWasm({
  memory = { initial: 1, max: 4 },
  allocBody = i32Const(1024),
  invokeBody,
  resumeBody,
  dataSegments = [],
}) {
  return buildWasmModule({
    memories: [memory],
    functions: [
      { typeIndex: 0, body: allocBody },
      { typeIndex: 1, body: invokeBody },
      { typeIndex: 1, body: resumeBody },
    ],
    exports: [
      { name: "memory", kind: 2, index: 0 },
      { name: "alloc", kind: 0, index: 0 },
      { name: "invoke", kind: 0, index: 1 },
      { name: "resume", kind: 0, index: 2 },
    ],
    dataSegments,
  });
}

/** Builds instructions that write `[tag, payloadOffset, payloadLength]` at recordAddr=16 and return 16. */
export function writeStaticReply(tag, payloadOffset, payloadLength, recordAddr = 16) {
  return [
    ...i32Store(i32Const(recordAddr), i32Const(tag)),
    ...i32Store(i32Const(recordAddr + 4), i32Const(payloadOffset)),
    ...i32Store(i32Const(recordAddr + 8), i32Const(payloadLength)),
    ...i32Const(recordAddr),
  ];
}

/** Builds instructions that echo the input buffer `(local 0, local 1)` with `tag`. */
export function writeEchoReply(tag, recordAddr = 16) {
  return [
    ...i32Store(i32Const(recordAddr), i32Const(tag)),
    ...i32Store(i32Const(recordAddr + 4), [OP.LOCAL_GET, 0]),
    ...i32Store(i32Const(recordAddr + 8), [OP.LOCAL_GET, 1]),
    ...i32Const(recordAddr),
  ];
}

/** Builds a Wasm fixture that echoes input as a result (tag 0). */
export function buildEchoResultWasm(memory = { initial: 1, max: 4 }) {
  return buildContractWasm({
    memory,
    invokeBody: writeEchoReply(0),
    resumeBody: writeEchoReply(0),
  });
}

/** Builds a Wasm fixture that requests a static host operation on invoke, then echoes resume payload as tag 0. */
export function buildHostOpWasm(hostRequestObj, { memory = { initial: 1, max: 4 }, onResumeTag = 0 } = {}) {
  const payload = Buffer.from(JSON.stringify(hostRequestObj), "utf8");
  const offset = 256;
  return buildContractWasm({
    memory,
    invokeBody: writeStaticReply(1, offset, payload.length),
    resumeBody: writeEchoReply(onResumeTag),
    dataSegments: [{ offset, bytes: Array.from(payload) }],
  });
}

/** Builds a Wasm fixture that returns a static tag & payload bytes on invoke. */
export function buildStaticReplyWasm(tag, payloadBytes, { memory = { initial: 1, max: 4 }, payloadOffset = 256, recordAddr = 16 } = {}) {
  const bytes = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(payloadBytes, "utf8");
  return buildContractWasm({
    memory,
    invokeBody: writeStaticReply(tag, payloadOffset, bytes.length, recordAddr),
    resumeBody: writeStaticReply(tag, payloadOffset, bytes.length, recordAddr),
    dataSegments: [{ offset: payloadOffset, bytes: Array.from(bytes) }],
  });
}

/** Builds a Wasm fixture that traps (`unreachable`) on invoke. */
export function buildTrapWasm(memory = { initial: 1, max: 4 }) {
  return buildContractWasm({
    memory,
    invokeBody: [OP.UNREACHABLE],
    resumeBody: [OP.UNREACHABLE],
  });
}

/** Builds a Wasm fixture that spins in an infinite loop on invoke without yielding. */
export function buildInfiniteLoopWasm(memory = { initial: 1, max: 4 }) {
  return buildContractWasm({
    memory,
    invokeBody: [OP.LOOP, 0x40, OP.BR, 0x00, OP.END, ...i32Const(0)],
    resumeBody: [OP.UNREACHABLE],
  });
}

/** Builds a Wasm fixture that requests one host operation on invoke, then spins in an infinite loop on resume. */
export function buildHostOpThenLoopWasm(hostRequestObj, { memory = { initial: 1, max: 4 } } = {}) {
  const payload = Buffer.from(JSON.stringify(hostRequestObj), "utf8");
  const offset = 256;
  return buildContractWasm({
    memory,
    invokeBody: writeStaticReply(1, offset, payload.length),
    resumeBody: [OP.LOOP, 0x40, OP.BR, 0x00, OP.END, ...i32Const(0)],
    dataSegments: [{ offset, bytes: Array.from(payload) }],
  });
}

/** Builds a Wasm fixture that tries to grow memory past its maximum and traps if grow returns -1. */
export function buildMemoryGrowTrapWasm(pagesToGrow = 10, memory = { initial: 1, max: 2 }) {
  return buildContractWasm({
    memory,
    invokeBody: [
      ...i32Const(pagesToGrow),
      OP.MEMORY_GROW,
      0x00,
      // Store result at 0, then trap unconditionally after attempting growth past max
      OP.UNREACHABLE,
    ],
    resumeBody: [OP.UNREACHABLE],
  });
}

export { I32, OP, i32Const };
