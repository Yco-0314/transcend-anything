import assert from "node:assert/strict";
import { test } from "node:test";

import { observeGguf } from "../src/artifact-gguf.ts";
import { ModelHeaderReadError, type ModelHeaderReader } from "../src/model-header-reader.ts";

function fixture(version: number, bigEndian = false) {
  const number = (n: number) => {
    const bytes = Buffer.alloc(4);
    if (bigEndian) bytes.writeUInt32BE(n);
    else bytes.writeUInt32LE(n);
    return bytes;
  };
  const wide = (n: bigint | number) => {
    const bytes = Buffer.alloc(8);
    if (bigEndian) bytes.writeBigUInt64BE(BigInt(n));
    else bytes.writeBigUInt64LE(BigInt(n));
    return bytes;
  };
  const string = (value: string) => {
    const bytes = Buffer.from(value);
    return Buffer.concat([wide(bytes.length), bytes]);
  };
  const entry = (key: string, kind: number, value: Buffer) =>
    Buffer.concat([string(key), number(kind), value]);
  const tensor = (name: string, shape: (number | bigint)[], kind: number, offset: number | bigint) =>
    Buffer.concat([string(name), number(shape.length), ...shape.map(wide), number(kind), wide(offset)]);
  const header = (metadata: Buffer[], tensors: Buffer[]) =>
    Buffer.concat([Buffer.from("GGUF"), number(version), wide(tensors.length), wide(metadata.length), ...metadata, ...tensors]);
  return { number, wide, string, entry, tensor, header };
}

function reader(bytes: Buffer, size = bytes.length, limit = Number.MAX_SAFE_INTEGER) {
  return {
    size,
    offset: 0,
    limit,
    async read(length: number) {
      if (this.offset + length > size) throw new ModelHeaderReadError("truncated");
      if (this.offset + length > limit) throw new ModelHeaderReadError("limit");
      assert.ok(this.offset + length <= bytes.length, "unexpected read beyond the declaration boundary");
      const value = bytes.subarray(this.offset, this.offset + length);
      this.offset += length;
      assert.equal(value.length, length);
      return value;
    },
  } satisfies ModelHeaderReader;
}

test("parses v2 and v3 declarations, reports offsets, and sizes a blocked tensor without reading payload", async () => {
  for (const [version, bigEndian] of [[2, false], [3, false], [3, true]] as const) {
    const { number, wide, string, entry, tensor, header } = fixture(version, bigEndian);
    const metadata = [
      entry("general.alignment", 4, number(64)),
      entry("general.name", 8, string("owned Ω")),
      entry("fixture.boundary", 10, wide(2n ** 63n)),
    ];
    const matrix = tensor("matrix", [2, 3], 0, 0);
    const blocked = tensor("blocked", [32, 2], 2, 64);
    const bytes = header(metadata, [matrix, blocked]);
    const dataStart = Math.ceil(bytes.length / 64) * 64;
    const input = reader(bytes, dataStart + 100);
    const result = await observeGguf(input);
    assert.equal(result.status, "observed");
    assert.equal(result.version, version);
    assert.equal(result.endianness, bigEndian ? "big" : "little");
    assert.equal(result.headerCoverage, "complete");
    assert.equal(result.storageStatus, "consistent");
    assert.equal(result.headerLength, bytes.length);
    assert.equal(result.dataStart, dataStart);
    assert.equal(result.dataSizeBytes, 100);
    assert.deepEqual(result.metadata, {
      "general.alignment": 64, "general.name": "owned Ω", "fixture.boundary": "9223372036854775808",
    });
    const tensors = result.tensors as Record<string, unknown>[];
    assert.deepEqual(tensors.map(({ name, dtype, shape, headerOffset, headerSizeBytes, dataOffset, sizeBytes }) =>
      ({ name, dtype, shape, headerOffset, headerSizeBytes, dataOffset, sizeBytes })), [
      { name: "matrix", dtype: "F32", shape: [2, 3], headerOffset: bytes.length - matrix.length - blocked.length,
        headerSizeBytes: matrix.length, dataOffset: dataStart, sizeBytes: 24 },
      { name: "blocked", dtype: "Q4_0", shape: [32, 2], headerOffset: bytes.length - blocked.length,
        headerSizeBytes: blocked.length, dataOffset: dataStart + 64, sizeBytes: 36 },
    ]);
    assert.equal(input.offset, bytes.length);
  }
});

test("keeps supported tensor sizes, large offsets and declarations distinct from storage problems", async () => {
  const { tensor, header } = fixture(3);
  const huge = 2n ** 54n;
  for (const { tensors, status, reason, expectedSize } of [
    { tensors: [tensor("future", [1], 999, 0)], status: "unverified", reason: "unsupported-tensor-type", expectedSize: null },
    { tensors: [tensor("bad-block", [16, 2], 2, 0)], status: "invalid", reason: "nondivisible-tensor-row", expectedSize: null },
    { tensors: [tensor("bad-offset", [4], 1, 7)], status: "invalid", reason: "misaligned-tensor-offset", expectedSize: 8 },
    { tensors: [tensor("wide", [16], 0, 0), tensor("overlap", [16], 0, 32)],
      status: "invalid", reason: "overlapping-tensors", expectedSize: 64 },
    { tensors: [tensor("big", [huge], 1, huge)], status: "truncated", reason: "tensor-past-end", expectedSize: String(huge * 2n) },
  ]) {
    const bytes = header([], tensors);
    const dataStart = Math.ceil(bytes.length / 32) * 32;
    const result = await observeGguf(reader(bytes, dataStart + 96));
    assert.equal(result.status, "partial");
    assert.equal(result.headerCoverage, "complete");
    assert.equal(result.storageStatus, status);
    assert.equal(result.storageReason, reason);
    const [first] = result.tensors as Record<string, unknown>[];
    assert.equal(first.sizeBytes, expectedSize);
    if (first.name === "big") {
      assert.deepEqual(first.shape, [String(huge)]);
      assert.equal(first.relativeDataOffset, String(huge));
      assert.equal(first.dataOffset, String(huge + BigInt(dataStart)));
    }
  }
});

test("accepts empty declarations, rank-zero tensors and aligned zero-byte tensors", async () => {
  const { tensor, header } = fixture(3);
  const empty = header([], []);
  const noPadding = await observeGguf(reader(empty));
  assert.equal(noPadding.status, "observed");
  assert.equal(noPadding.dataSizeBytes, 0);
  assert.deepEqual(noPadding.tensors, []);
  const padded = await observeGguf(reader(empty, 32));
  assert.equal(padded.status, "observed");
  assert.equal(padded.dataStart, 32);
  const bytes = header([], [tensor("scalar", [], 26, 0), tensor("empty", [0, 12], 15, 32)]);
  const dataStart = Math.ceil(bytes.length / 32) * 32;
  const result = await observeGguf(reader(bytes, dataStart + 32));
  assert.equal(result.storageStatus, "consistent");
  const tensors = result.tensors as Record<string, unknown>[];
  assert.deepEqual(tensors.map(({ shape, sizeBytes }) => [shape, sizeBytes]), [[[], 4], [[0, 12], 0]]);
});

test("preserves typed metadata, traverses long tokenizer arrays, and never retains every element", async () => {
  const { number, wide, string, header, entry } = fixture(3, true);
  const words = Array.from({ length: 300 }, (_, index) => string(`word-${index}`));
  const summary = Buffer.concat([number(8), wide(words.length), ...words]);
  const lengths = Buffer.concat([number(4), wide(words.length), ...words.map((word) => number(word.length - 8))]);
  const nested = Buffer.concat([number(9), wide(1), number(10), wide(1), wide(2n ** 64n - 1n)]);
  const wideNegative = Buffer.alloc(8);
  wideNegative.writeBigInt64BE(-(2n ** 63n));
  const bytes = header([
    entry("tokenizer.ggml.tokens", 9, summary),
    entry("fixture.lengths", 9, lengths),
    entry("fixture.nested", 9, nested),
    entry("fixture.negative", 11, wideNegative),
    entry("fixture.description", 8, string("d".repeat(2048))),
  ], []);
  const result = await observeGguf(reader(bytes));
  assert.equal(result.status, "observed");
  assert.deepEqual(result.metadata, {
    "tokenizer.ggml.tokens": { elementType: "string", count: 300,
      preview: Array.from({ length: 16 }, (_, index) => `word-${index}`) },
    "fixture.lengths": { elementType: "uint32", count: 300, preview: Array(10).fill(6).concat(Array(6).fill(7)) },
    "fixture.nested": [{ elementType: "uint64", count: 1, preview: ["18446744073709551615"] }],
    "fixture.negative": "-9223372036854775808",
    "fixture.description": { byteLength: 2048 },
  });
  const entries = result.metadataEntries as Record<string, unknown>[];
  assert.deepEqual(entries.map(({ type, elementType }) => [type, elementType]),
    [["array", "string"], ["array", "uint32"], ["array", "array"], ["int64", undefined], ["string", undefined]]);
});

test("reports incomplete and invalid declaration causes separately from unverified storage", async () => {
  const { number, wide, string, header, entry, tensor } = fixture(3);
  const good = entry("general.name", 8, string("owned"));
  for (const { metadata, tensors, coverage, reason } of [
    { metadata: [good, good], tensors: [], coverage: "invalid", reason: "duplicate-metadata-key" },
    { metadata: [good, entry("fixture.bad", 99, Buffer.alloc(0))], tensors: [], coverage: "incomplete", reason: "unsupported-metadata-type" },
    { metadata: [good, entry("fixture.bool", 7, Buffer.from([2]))], tensors: [], coverage: "invalid", reason: "invalid-boolean" },
    { metadata: [good, entry("fixture.words", 9, Buffer.concat([number(8), wide(300_001)]))],
      tensors: [], coverage: "incomplete", reason: "metadata-array-limit" },
    { metadata: [good], tensors: [tensor("repeat", [1], 1, 0), tensor("repeat", [1], 1, 32)],
      coverage: "invalid", reason: "duplicate-tensor-name" },
  ]) {
    const result = await observeGguf(reader(header(metadata, tensors)));
    assert.equal(result.headerCoverage, coverage);
    assert.equal(result.storageStatus, "unverified");
    assert.equal(result.reason, reason);
    assert.deepEqual(result.metadata, { "general.name": "owned" });
  }
  const bytes = header([good], [tensor("sample", [1], 1, 0)]);
  const beyondFile = await observeGguf(reader(bytes.subarray(0, bytes.length - 1)));
  const beyondBudget = await observeGguf(reader(bytes, bytes.length, bytes.length - 1));
  assert.equal(beyondFile.reason, "truncated-header");
  assert.equal(beyondBudget.reason, "header-byte-limit");
  for (const result of [beyondFile, beyondBudget]) {
    assert.equal(result.headerCoverage, "incomplete");
    assert.equal(result.storageStatus, "unverified");
  }
});

test("requires the literal GGUF signature before interpreting declarations", async () => {
  const bytes = fixture(3).header([], []);
  for (const [index, byte] of Buffer.from("GGUF").entries()) bytes[index] = byte | 0x80;
  assert.equal((await observeGguf(reader(bytes))).status, "unrecognized");
});
