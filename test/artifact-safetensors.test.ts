import assert from "node:assert/strict";
import { test } from "node:test";
import { observeSafetensors } from "../src/artifact-safetensors.ts";
import { ModelHeaderReadError, type ModelHeaderReader } from "../src/model-header-reader.ts";

const headerLimit = 16 * 1024 * 1024;

function encode(header: string | Buffer, declaredLength?: bigint) {
  const text = Buffer.from(header);
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64LE(declaredLength ?? BigInt(text.length));
  return Buffer.concat([prefix, text]);
}

function source(header: Buffer, payloadSize = 0, limit = headerLimit) {
  const reader = {
    size: header.length + payloadSize,
    limit,
    offset: 0,
    async read(length: number) {
      if (length > this.size - this.offset) throw new ModelHeaderReadError("truncated");
      assert.ok(length <= header.length - this.offset, "The parser requested bytes beyond the supplied header.");
      assert.ok(length <= this.limit - this.offset, "The parser requested bytes beyond its observation budget.");
      const start = this.offset;
      this.offset += length;
      return header.subarray(start, this.offset);
    },
  } satisfies ModelHeaderReader;
  return reader;
}

function tensor(dtype: string, shape: number[], begin: number, end: number) {
  return { dtype, shape, data_offsets: [begin, end] };
}

test("safetensors reports UTF-8 header locations, scalar and empty tensors without requesting payload bytes", async () => {
  const raw = JSON.stringify({
    __metadata__: { label: "Ω and 🧵" },
    "尾": tensor("U8", [2, 0], 7, 7),
    scalar: tensor("F32", [], 0, 4),
    packed: tensor("F6_E3M2", [4], 4, 7),
  });
  const bytes = encode(raw + "    ");
  const reader = source(bytes, 7);
  const result = await observeSafetensors(reader);
  assert.equal(result.status, "observed");
  assert.equal(result.headerCoverage, "complete");
  assert.equal(result.storageStatus, "consistent");
  assert.equal(result.headerLength, bytes.length - 8);
  assert.equal(result.headerJsonSizeBytes, Buffer.byteLength(raw));
  assert.equal(result.dataStart, bytes.length);
  assert.equal(result.dataSizeBytes, 7);
  assert.equal(result.tensorCount, 3);
  assert.deepEqual(result.metadata, { label: "Ω and 🧵" });
  const tensors = result.tensors as { name: string; dtype: string; dtypeBits: number; shape: number[];
    dataOffset: number; sizeBytes: number; headerOffset: number; headerSizeBytes: number }[];
  assert.deepEqual(tensors.map(({ name, dtype, dtypeBits, shape, dataOffset, sizeBytes }) =>
    ({ name, dtype, dtypeBits, shape, dataOffset, sizeBytes })), [
    { name: "尾", dtype: "U8", dtypeBits: 8, shape: [2, 0], dataOffset: bytes.length + 7, sizeBytes: 0 },
    { name: "scalar", dtype: "F32", dtypeBits: 32, shape: [], dataOffset: bytes.length, sizeBytes: 4 },
    { name: "packed", dtype: "F6_E3M2", dtypeBits: 6, shape: [4], dataOffset: bytes.length + 4, sizeBytes: 3 },
  ]);
  for (const { name, headerOffset, headerSizeBytes } of tensors) {
    const chunk = bytes.subarray(headerOffset, headerOffset + headerSizeBytes).toString("utf8");
    assert.deepEqual(Object.keys(JSON.parse("{" + chunk + "}")), [name]);
  }
  assert.equal(reader.offset, bytes.length);
});

test("safetensors accepts an empty header and packed widths on byte boundaries", async () => {
  const empty = await observeSafetensors(source(encode("{}      ")));
  assert.equal(empty.status, "observed");
  assert.equal(empty.tensorCount, 0);
  assert.equal(empty.storageStatus, "consistent");
  const packed = encode(JSON.stringify({ pair: tensor("F4", [2], 0, 1) }));
  assert.equal((await observeSafetensors(source(packed, 1))).status, "observed");
});

test("safetensors distinguishes an incomplete header, an invalid declaration and truncated storage", async () => {
  const good = encode(JSON.stringify({ matrix: tensor("F32", [2, 3], 0, 24) }));
  const prefix = await observeSafetensors(source(good.subarray(0, 7)));
  assert.equal(prefix.headerCoverage, "incomplete");
  assert.match(String(prefix.reason), /truncated.*length prefix/i);
  const incomplete = await observeSafetensors(source(good.subarray(0, -1)));
  assert.equal(incomplete.headerCoverage, "incomplete");
  assert.equal(incomplete.storageStatus, "unverified");
  assert.match(String(incomplete.reason), /truncated.*header/i);

  const invalid = await observeSafetensors(source(encode('{"matrix":{"dtype":"F32","shape":[2,3]}}'), 24));
  assert.equal(invalid.headerCoverage, "invalid");
  assert.equal(invalid.storageStatus, "unverified");
  assert.match(String(invalid.reason), /missing.*data_offsets/i);

  const truncated = await observeSafetensors(source(good, 23));
  assert.equal(truncated.status, "partial");
  assert.equal(truncated.headerCoverage, "complete");
  assert.equal(truncated.storageStatus, "truncated");
  assert.equal(truncated.tensorCount, 1);
  assert.match(String(truncated.reason), /truncated.*storage/i);
});

test("safetensors detects repeated decoded keys and admits ordinary names such as __proto__", async () => {
  const spec = JSON.stringify(tensor("U8", [0], 0, 0));
  const badHeaders = [
    '{"n":' + spec + ',"\\u006e":' + spec + "}",
    '{"__metadata__":{"name":"first","\\u006eame":"second"}}',
    '{"__metadata__":{},"\\u005f_metadata__":{}}',
    '{"n":{"dtype":"U8","shape":[0],"data_offsets":[0,0],"\\u0064type":"F32"}}',
  ];
  for (const header of badHeaders) {
    const result = await observeSafetensors(source(encode(header)));
    assert.equal(result.headerCoverage, "invalid");
    assert.match(String(result.reason), /duplicate/i);
    assert.deepEqual(result.tensors, []);
  }
  const safe = await observeSafetensors(source(encode('{"__metadata__":{"__proto__":"text"},"__proto__":' + spec + "}")));
  assert.equal(safe.status, "observed");
  assert.deepEqual(Object.keys(safe.metadata as object), ["__proto__"]);
  assert.deepEqual((safe.tensors as { name: string }[]).map(({ name }) => name), ["__proto__"]);
});

test("safetensors declares invalid storage for gaps, overlaps, inaccurate widths and non-byte-aligned shapes", async () => {
  const fixtures = [
    [{ a: tensor("U8", [2], 1, 3) }, 3, /gap/i],
    [{ a: tensor("U8", [2], 0, 2), b: tensor("U8", [2], 1, 3) }, 3, /overlap/i],
    [{ a: tensor("U8", [2], 0, 2) }, 3, /unindexed/i],
    [{ a: tensor("U8", [3], 0, 2) }, 2, /width|length/i],
    [{ a: tensor("F4", [3], 0, 2) }, 2, /byte.align/i],
    [{ a: tensor("U8", [0], 2, 1) }, 2, /reversed/i],
  ] as const;
  for (const [header, size, reason] of fixtures) {
    const result = await observeSafetensors(source(encode(JSON.stringify(header)), size));
    assert.equal(result.status, "partial");
    assert.equal(result.headerCoverage, "complete");
    assert.equal(result.storageStatus, "invalid");
    assert.match(String(result.reason), reason);
  }
  const unknown = await observeSafetensors(source(encode(JSON.stringify({ a: tensor("FUTURE", [1], 0, 1) })), 1));
  assert.equal(unknown.headerCoverage, "complete");
  assert.equal(unknown.storageStatus, "unverified");
  assert.match(String(unknown.reason), /unsupported.*dtype/i);
});

test("safetensors enforces JSON and integer grammar including UTF-8 and space padding", async () => {
  const headers = [
    '{"__metadata__":{"name":1}}', '{"n":{"dtype":"U8","shape":[1.0],"data_offsets":[0,1]}}',
    '{"n":{"dtype":"U8","shape":[01],"data_offsets":[0,1]}}',
    '{"n":{"dtype":"U8","shape":[1e0],"data_offsets":[0,1]}}',
    '{"n":{"dtype":"U8","shape":[-0],"data_offsets":[0,1]}}',
    '{"n":{"dtype":"U8","shape":[1],"data_offsets":[0,1,2]}}',
    '{"__metadata__":{"name":"\\ud800"}}', "{}\t", "{}{}", '{"__metadata__":{},}',
    Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x22, 0x30, 0x22, 0x7d]),
  ];
  for (const header of headers) {
    const result = await observeSafetensors(source(encode(header)));
    assert.equal(result.headerCoverage, "invalid", String(header));
    assert.equal(result.status, "partial", String(header));
  }
  const wide = '{"n":{"dtype":"U8","shape":[9007199254740993],"data_offsets":[0,1]}}';
  const result = await observeSafetensors(source(encode(wide)));
  assert.equal(result.headerCoverage, "incomplete");
  assert.match(String(result.reason), /exact integer/i);
  const outOfRange = await observeSafetensors(source(encode("", 0xffff_ffff_ffff_ffffn)));
  assert.equal(outOfRange.headerCoverage, "incomplete");
  assert.equal(outOfRange.headerLength, "18446744073709551615");
  assert.equal(outOfRange.dataStart, "18446744073709551623");
});

test("safetensors reads only the prefix for a header above budget and supports realistic inventories", async () => {
  const tooLarge = source(encode(Buffer.alloc(0), BigInt(headerLimit)), headerLimit);
  const limited = await observeSafetensors(tooLarge);
  assert.equal(limited.headerCoverage, "incomplete");
  assert.match(String(limited.reason), /header.*limit/i);
  assert.equal(tooLarge.offset, 8);
  const shape = Object.fromEntries(Array.from({ length: 4096 }, (_, index) => ["t" + index, tensor("U8", [0], 0, 0)]));
  const realistic = await observeSafetensors(source(encode(JSON.stringify(shape))));
  assert.equal(realistic.status, "observed");
  assert.equal(realistic.tensorCount, 4096);
});
