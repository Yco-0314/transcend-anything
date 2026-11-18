import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectArtifact } from "../src/artifact-observer.ts";

const header = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
const profile = "inspect-wasm-interface";

function u32(value: number): number[] {
  const bytes = [];
  do {
    const low = value & 0x7f;
    value >>>= 7;
    bytes.push(low | (value ? 0x80 : 0));
  } while (value);
  return bytes;
}

function name(value: string): number[] {
  const bytes = Buffer.from(value);
  return [...u32(bytes.length), ...bytes];
}

function section(id: number, body: number[]): Buffer {
  return Buffer.from([id, ...u32(body.length), ...body]);
}

function records(id: number, entries: number[][]): Buffer {
  return section(id, [...u32(entries.length), ...entries.flat()]);
}

function imported(module: string, field: string, descriptor: number[]): number[] {
  return [...name(module), ...name(field), ...descriptor];
}

function exported(field: string, kind: number, index: number): number[] {
  return [...name(field), kind, ...u32(index)];
}

test("Wasm interface reports core imports and exports with independent indices and original ranges", () => {
  const importRecords = [
    imported("env", "log", [0, 0]),
    imported("env", "tab", [1, 0x70, 0, 1]),
    imported("env", "mem", [2, 1, 1, 2]),
    imported("env", "flag", [3, 0x7f, 1]),
    imported("env", "err", [4, 0, 0]),
    imported("", "收尾", [0, 0]),
  ];
  const exportRecords = [
    exported("finish", 0, 1), exported("", 1, 0), exported("memory", 2, 0),
    exported("flag", 3, 0), exported("error", 4, 0),
  ];
  const bytes = Buffer.concat([header, section(1, [1, 0x60, 0, 0]), records(2, importRecords), records(7, exportRecords)]);
  assert.equal(WebAssembly.validate(bytes), true);
  const result = inspectArtifact(profile, bytes);
  assert.equal(result.status, "observed");
  assert.deepEqual(result.imports.map(({ module, name, kind, index, typeIndex }) => [module, name, kind, index, typeIndex]), [
    ["env", "log", "function", 0, 0], ["env", "tab", "table", 0, undefined],
    ["env", "mem", "memory", 0, undefined], ["env", "flag", "global", 0, undefined],
    ["env", "err", "tag", 0, 0], ["", "收尾", "function", 1, 0],
  ]);
  assert.deepEqual(result.exports.map(({ name, kind, index }) => [name, kind, index]), [
    ["finish", "function", 1], ["", "table", 0], ["memory", "memory", 0], ["flag", "global", 0], ["error", "tag", 0],
  ]);
  for (const [position, entry] of [...result.imports, ...result.exports].entries()) {
    assert.deepEqual([...bytes.subarray(entry.byteOffset, entry.byteOffset + entry.sizeBytes)],
      [...importRecords, ...exportRecords][position]);
  }
});

test("Wasm interface reads padded limits and typed references without shifting the next record", () => {
  const bytes = Buffer.concat([header, records(2, [
    imported("env", "typed", [1, 0x63, 0x70, 0, 0]),
    imported("env", "typedGlobal", [3, 0x64, 0xc0, 0, 0]),
    imported("env", "padded32", [2, 0, 0x80, 0x80, 0x80, 0x80, 0x80, 0]),
    imported("env", "memory64", [2, 4, 0x80, 0x80, 0x80, 0x80, 0x10]),
    imported("env", "next", [0, 0]),
  ])]);
  const result = inspectArtifact(profile, bytes);
  assert.equal(result.status, "observed");
  assert.deepEqual(result.imports.map(({ kind, name }) => [kind, name]), [
    ["table", "typed"], ["global", "typedGlobal"], ["memory", "padded32"], ["memory", "memory64"], ["function", "next"],
  ]);
});

test("Wasm interface preserves verified records and later sections after an unsupported import type", () => {
  const bytes = Buffer.concat([header, records(2, [imported("env", "defined", [0, 1]), imported("env", "unknown", [5])]),
    records(7, [exported("kept", 0, 0)])]);
  const result = inspectArtifact(profile, bytes);
  assert.equal(result.status, "partial");
  assert.match(result.reason, /Unsupported Wasm import kind/u);
  assert.deepEqual(result.imports.map(({ name }) => name), ["defined"]);
  assert.deepEqual(result.exports.map(({ name }) => name), ["kept"]);
});

test("Wasm interface refuses truncated encodings, unsupported versions and ambiguous section duplicates", () => {
  const fixtures = [
    [section(7, [1, ...name("short"), 0, 0x80]), /export index/u],
    [section(2, [1, 1, 0xff, 0, 0, 0]), /import name/u],
    [section(7, [0, 1]), /trailing bytes/u],
    [records(7, Array.from({ length: 1025 }, (_, index) => exported(String(index), 0, index))), /entry limit/u],
    [records(2, [imported("x", "flag", [2, 0x80])]), /Unsupported Wasm limits flags/u],
    [records(2, [imported("x", "wide32", [2, 0, ...Array(9).fill(0x80), 0x02])]), /Wasm limits/u],
    [records(2, [imported("x", "wide", [2, 4, ...Array(9).fill(0x80), 0x02])]), /Wasm limits/u],
    [Buffer.concat([records(7, []), records(7, [])]), /Duplicate Wasm export section/u],
    [Buffer.from([7, 0x7f]), /section length/u],
  ];
  for (const [fixture, reason] of fixtures) {
    const result = inspectArtifact(profile, Buffer.concat([header, fixture]));
    assert.equal(result.status, "partial");
    assert.match(result.reason, reason);
  }
  const newer = Buffer.from(header);
  newer.writeUInt32LE(2, 4);
  assert.match(inspectArtifact(profile, newer).reason, /Unsupported Wasm core module version/u);
});

test("Wasm framing remains available for files with unsupported interface metadata", () => {
  const bytes = Buffer.concat([header, records(7, [exported("future", 5, 0)])]);
  const framed = inspectArtifact("inspect-wasm-artifact", bytes);
  assert.equal(framed.status, "observed");
  assert.equal("exports" in framed, false);
  const result = inspectArtifact(profile, bytes);
  assert.equal(result.status, "partial");
  assert.match(result.reason, /Unsupported Wasm export kind/u);
});
