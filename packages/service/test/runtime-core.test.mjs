import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { isApiValue } from "@wyrd-company/kiroshi-service-contract";

import {
  backendFailed,
  cancelledError,
  httpStatusForError,
  interruptedError,
  invalidInputError,
  invalidReply,
  sanitizeMessage,
  timeoutError,
} from "../src/runtime/errors.mjs";
import { createFrameReader, encodeFrame, FrameError, writeFrame } from "../src/runtime/framing.mjs";
import { compileJsonSchema, validateJsonSchema } from "../src/runtime/json-schema.mjs";
import { isProcessRunning, parseLinuxProcStat, readProcessRssBytes, readProcessStartTime } from "../src/runtime/process-identity.mjs";
import { createWasmAdapter, inspectWasmModule, WASM_PAGE_BYTES, WasmContractError } from "../src/runtime/wasm.mjs";
import {
  buildContractWasm,
  buildEchoResultWasm,
  buildHostOpWasm,
  buildStaticReplyWasm,
  buildTrapWasm,
  buildWasmModule,
  I32,
  i32Const,
  writeStaticReply,
} from "./support/wasm-builder.mjs";

test("runtime error helpers produce schema-valid caller-safe ApiError objects and contract HTTP statuses", () => {
  const errors = [
    backendFailed("raw\ncontrol\tchars\x00withheld"),
    invalidReply(),
    timeoutError(),
    cancelledError(),
    interruptedError("access_revoked", { kind: "controller" }),
    interruptedError("server_lost", { kind: "server", environmentId: "env-a" }),
    invalidInputError("input_schema"),
  ];
  for (const error of errors) {
    assert.equal(isApiValue("ApiError", error), true, `Expected valid ApiError: ${JSON.stringify(error)}`);
    assert.equal(/[\u0000-\u001f\u007f]/u.test(error.message), false);
  }
  assert.equal(httpStatusForError(backendFailed()), 502);
  assert.equal(httpStatusForError(invalidReply()), 502);
  assert.equal(httpStatusForError(timeoutError()), 504);
  assert.equal(httpStatusForError(cancelledError()), 409);
  assert.equal(httpStatusForError(interruptedError("withdrawn", { kind: "controller" })), 502);
  assert.equal(httpStatusForError({ code: "example.notes/not_found", message: "Missing." }), 422);
  assert.equal([...sanitizeMessage("x".repeat(600), "fallback")].length, 500);
});

test("framing enforces maxBytes before buffering and rejects invalid UTF-8 or non-JSON frames", async () => {
  const stream = new PassThrough();
  const received = [];
  const errors = [];
  let ended = false;
  createFrameReader(stream, {
    maxBytes: 128,
    onMessage: (msg) => received.push(msg),
    onError: (err) => errors.push(err),
    onEnd: () => {
      ended = true;
    },
  });

  await writeFrame(stream, { hello: "café" }, 128);
  await writeFrame(stream, { count: 42 }, 128);
  stream.end();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(received, [{ hello: "café" }, { count: 42 }]);
  assert.deepEqual(errors, []);
  assert.equal(ended, true);

  // Oversized frame header rejected immediately without sending payload bytes.
  const oversizeStream = new PassThrough();
  const oversizeErrors = [];
  createFrameReader(oversizeStream, {
    maxBytes: 64,
    onError: (err) => oversizeErrors.push(err),
  });
  const header = Buffer.alloc(4);
  header.writeUInt32BE(1024 * 1024, 0);
  oversizeStream.write(header);
  assert.equal(oversizeErrors.length, 1);
  assert.equal(oversizeErrors[0] instanceof FrameError, true);
  assert.equal(oversizeErrors[0].code, "message_too_large");

  // encodeFrame rejects payloads exceeding maxBytes.
  assert.throws(() => encodeFrame({ text: "a".repeat(200) }, 64), (err) => err instanceof FrameError && err.code === "message_too_large");

  // Invalid UTF-8 rejected.
  const utf8Stream = new PassThrough();
  const utf8Errors = [];
  createFrameReader(utf8Stream, { maxBytes: 64, onError: (err) => utf8Errors.push(err) });
  const badFrame = Buffer.from([0, 0, 0, 2, 0xff, 0xfe]);
  utf8Stream.write(badFrame);
  assert.equal(utf8Errors.length, 1);
  assert.equal(utf8Errors[0].code, "invalid_json");
});

test("JSON Schema validator enforces supported keywords and fails closed on unsupported keywords", () => {
  const validate = compileJsonSchema({
    type: "object",
    properties: {
      text: { type: "string", minLength: 1, maxLength: 10 },
      count: { type: "integer", minimum: 0, maximum: 5 },
      tags: { type: "array", items: { type: "string" }, uniqueItems: true },
    },
    required: ["text"],
    additionalProperties: false,
  });
  assert.equal(validate({ text: "ok", count: 2, tags: ["a", "b"] }), true);
  assert.equal(validate({ text: "", count: 2 }), false);
  assert.equal(validate({ text: "ok", count: 6 }), false);
  assert.equal(validate({ text: "ok", tags: ["a", "a"] }), false);
  assert.equal(validate({ text: "ok", extra: true }), false);
  assert.throws(() => validateJsonSchema({ type: "string", format: "email" }, "a@b"), /unsupported JSON Schema keyword/u);
});

test("process identity reads live start time, parses comm with parentheses, and reads RSS on Linux", () => {
  const parsed = parseLinuxProcStat("12345 (node (worker)) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654321 0 0");
  assert.deepEqual(parsed, { state: "S", startTime: "987654321" });
  const selfStart = readProcessStartTime(process.pid);
  assert.ok(typeof selfStart === "string" && selfStart.length > 0);
  assert.equal(isProcessRunning(process.pid, selfStart), true);
  assert.equal(isProcessRunning(process.pid, `${selfStart}-different`), false);
  assert.equal(isProcessRunning(999_999_999, "1"), false);
  if (process.platform === "linux") {
    const rss = readProcessRssBytes(process.pid);
    assert.ok(typeof rss === "number" && rss > 0);
  }
});

test("Wasm binary inspection and adapter enforce imports, 32-bit memory max, signatures, bounds, UTF-8 and traps", async () => {
  const validBytes = buildEchoResultWasm({ initial: 1, max: 4 });
  const info = inspectWasmModule(validBytes, { maxMemoryBytes: 4 * WASM_PAGE_BYTES });
  assert.deepEqual(info, {
    initialPages: 1,
    maximumPages: 4,
    initialBytes: WASM_PAGE_BYTES,
    maximumBytes: 4 * WASM_PAGE_BYTES,
  });

  // Rejects memory max above limit.
  assert.throws(
    () => inspectWasmModule(validBytes, { maxMemoryBytes: 2 * WASM_PAGE_BYTES }),
    (err) => err instanceof WasmContractError && err.code === "memory_limit_exceeded",
  );

  // Rejects memory without maximum.
  const noMaxBytes = buildEchoResultWasm({ initial: 1, max: null });
  assert.throws(
    () => inspectWasmModule(noMaxBytes, { maxMemoryBytes: 64 * WASM_PAGE_BYTES }),
    (err) => err instanceof WasmContractError && err.code === "missing_memory_max",
  );

  // Rejects memory64.
  const mem64Bytes = buildEchoResultWasm({ initial: 1, max: 2, memory64: true });
  assert.throws(
    () => inspectWasmModule(mem64Bytes, { maxMemoryBytes: 64 * WASM_PAGE_BYTES }),
    (err) => err instanceof WasmContractError && err.code === "invalid_memory",
  );

  // Rejects modules declaring multiple linear memories (including an unexported second memory).
  const multiMemBytes = buildWasmModule({
    memories: [
      { initial: 1, max: 2 },
      { initial: 1, max: 64 },
    ],
    functions: [
      { typeIndex: 0, body: i32Const(1024) },
      { typeIndex: 1, body: i32Const(16) },
      { typeIndex: 1, body: i32Const(16) },
    ],
    exports: [
      { name: "memory", kind: 2, index: 0 },
      { name: "alloc", kind: 0, index: 0 },
      { name: "invoke", kind: 0, index: 1 },
      { name: "resume", kind: 0, index: 2 },
    ],
  });
  assert.throws(
    () => inspectWasmModule(multiMemBytes, { maxMemoryBytes: 8 * WASM_PAGE_BYTES }),
    (err) => err instanceof WasmContractError && err.code === "invalid_memory",
  );

  // Rejects modules with imports.
  const importBytes = buildWasmModule({
    types: [{ params: [], results: [] }],
    imports: [{ module: "env", name: "leak", kind: 0, index: 0 }],
    memories: [{ initial: 1, max: 2 }],
    exports: [{ name: "memory", kind: 2, index: 0 }],
  });
  assert.throws(
    () => inspectWasmModule(importBytes, { maxMemoryBytes: 64 * WASM_PAGE_BYTES }),
    (err) => err instanceof WasmContractError && err.code === "unexpected_imports",
  );

  // Rejects wrong export signature.
  const badSigBytes = buildWasmModule({
    types: [
      { params: [I32], results: [I32] },
      { params: [I32], results: [I32] }, // invoke should take (i32, i32)
    ],
    memories: [{ initial: 1, max: 2 }],
    functions: [
      { typeIndex: 0, body: i32Const(1024) },
      { typeIndex: 1, body: i32Const(16) },
      { typeIndex: 1, body: i32Const(16) },
    ],
    exports: [
      { name: "memory", kind: 2, index: 0 },
      { name: "alloc", kind: 0, index: 0 },
      { name: "invoke", kind: 0, index: 1 },
      { name: "resume", kind: 0, index: 2 },
    ],
  });
  assert.throws(
    () => inspectWasmModule(badSigBytes, { maxMemoryBytes: 64 * WASM_PAGE_BYTES }),
    (err) => err instanceof WasmContractError && err.code === "invalid_signature",
  );

  // Round-trip host operation + resume with Unicode payload.
  const hostOpBytes = buildHostOpWasm({ operation: "state.read", input: { key: "café" } });
  const adapter = await createWasmAdapter(hostOpBytes, { maxMemoryBytes: 8 * WASM_PAGE_BYTES, maxMessageBytes: 4096 });
  assert.deepEqual(adapter.step("invoke", { operation: "echo", input: { text: "café" } }), [1, { operation: "state.read", input: { key: "café" } }]);
  assert.deepEqual(adapter.step("resume", { result: { value: "café" } }), [0, { result: { value: "café" } }]);

  // Traps map to backend_failed.
  const trapAdapter = await createWasmAdapter(buildTrapWasm(), { maxMemoryBytes: 8 * WASM_PAGE_BYTES, maxMessageBytes: 4096 });
  assert.throws(() => trapAdapter.step("invoke", { operation: "x", input: {} }), (err) => err instanceof WasmContractError && err.code === "backend_failed");

  // Out-of-bounds alloc offset (including uint32 wrap-around near 0xffffffff) maps to invalid_reply.
  const oobAlloc = buildContractWasm({
    allocBody: i32Const(-4), // 0xfffffffc unsigned
    invokeBody: writeStaticReply(0, 256, 2),
    resumeBody: writeStaticReply(0, 256, 2),
  });
  const oobAllocAdapter = await createWasmAdapter(oobAlloc, { maxMemoryBytes: 8 * WASM_PAGE_BYTES, maxMessageBytes: 4096 });
  assert.throws(() => oobAllocAdapter.step("invoke", { operation: "x", input: {} }), (err) => err instanceof WasmContractError && err.code === "invalid_reply");

  // Out-of-bounds reply record maps to invalid_reply.
  const oobRecord = buildContractWasm({
    invokeBody: i32Const(WASM_PAGE_BYTES - 4), // 12 bytes past 1 page
    resumeBody: i32Const(16),
  });
  const oobRecordAdapter = await createWasmAdapter(oobRecord, { maxMemoryBytes: 8 * WASM_PAGE_BYTES, maxMessageBytes: 4096 });
  assert.throws(() => oobRecordAdapter.step("invoke", { operation: "x", input: {} }), (err) => err instanceof WasmContractError && err.code === "invalid_reply");

  // Invalid UTF-8 reply maps to invalid_reply.
  const badUtf8 = buildStaticReplyWasm(0, Buffer.from([0xff, 0xfe, 0xfd]));
  const badUtf8Adapter = await createWasmAdapter(badUtf8, { maxMemoryBytes: 8 * WASM_PAGE_BYTES, maxMessageBytes: 4096 });
  assert.throws(() => badUtf8Adapter.step("invoke", { operation: "x", input: {} }), (err) => err instanceof WasmContractError && err.code === "invalid_reply");

  // Reply exceeding maxMessageBytes maps to invalid_reply.
  const bigReply = buildStaticReplyWasm(0, JSON.stringify({ data: "a".repeat(200) }));
  const bigReplyAdapter = await createWasmAdapter(bigReply, { maxMemoryBytes: 8 * WASM_PAGE_BYTES, maxMessageBytes: 64 });
  assert.throws(() => bigReplyAdapter.step("invoke", { operation: "x", input: {} }), (err) => err instanceof WasmContractError && err.code === "invalid_reply");
});
