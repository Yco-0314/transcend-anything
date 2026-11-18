import assert from "node:assert/strict";
import { test } from "node:test";
import { observeElf } from "../src/artifact-elf.ts";

function dynamicElf(bits = 64, little = true) {
  const bytes = Buffer.alloc(640);
  const wide = bits === 64;
  const header = wide ? 64 : 52;
  const programEntry = wide ? 56 : 32;
  const width = wide ? 8 : 4;
  const sizes = wide ? 52 : 40;
  const dynamic = 256;
  const strings = 512;
  const base = wide ? 0x100000000n + 0x400000n : 0x400000n;
  const table = Buffer.from("\0libz.so\0liba.so\0sample.so\0/old\0$ORIGIN/lib\0");
  const entries = [[1, 1], [1, 9], [14, 17], [15, 27], [29, 32], [5, base + BigInt(strings)], [10, table.length], [0, 0]];
  const u16 = (at: number, value: number) => little ? bytes.writeUInt16LE(value, at) : bytes.writeUInt16BE(value, at);
  const u32 = (at: number, value: number) => little ? bytes.writeUInt32LE(value, at) : bytes.writeUInt32BE(value, at);
  const word = (at: number, value: number | bigint) => wide
    ? little ? bytes.writeBigUInt64LE(BigInt(value), at) : bytes.writeBigUInt64BE(BigInt(value), at)
    : u32(at, Number(value));
  function segment(index: number, type: number, offset: number, address: bigint, size: number) {
    const at = header + programEntry * index;
    u32(at, type);
    word(at + (wide ? 8 : 4), offset);
    word(at + (wide ? 16 : 8), address);
    word(at + (wide ? 32 : 16), size);
    word(at + (wide ? 40 : 20), size);
  }
  bytes.set([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, little ? 1 : 2, 1]);
  u16(16, 3);
  u32(20, 1);
  word(wide ? 32 : 28, header);
  u16(sizes, header);
  u16(sizes + 2, programEntry);
  u16(sizes + 4, 2);
  segment(0, 1, 0, base, bytes.length);
  segment(1, 2, dynamic, base + BigInt(dynamic), entries.length * width * 2);
  entries.forEach(([tag, value], index) => {
    const at = dynamic + index * width * 2;
    word(at, tag);
    word(at + width, value);
  });
  table.copy(bytes, strings);
  return { bytes, dynamic, strings, base, segment, word, u16, sizes };
}

const observe = (bytes: Buffer) => observeElf(bytes, "inspect-elf-dependencies");

for (const bits of [32, 64]) {
  for (const little of [true, false]) {
    test(`sectionless ELF${bits} ${little ? "little" : "big"} endian records ordered, byte-backed dependencies`, () => {
      const { bytes, dynamic, strings } = dynamicElf(bits, little);
      const evidence = (value: string, offset: number, index: number) => ({
        value, byteOffset: strings + offset, sizeBytes: Buffer.byteLength(value) + 1, entryByteOffset: dynamic + index * bits / 4,
      });
      const result = observe(bytes);
      assert.equal(result.status, "observed");
      assert.equal(result.dynamicSegmentPresent, true);
      assert.deepEqual(result.needed, [evidence("libz.so", 1, 0), evidence("liba.so", 9, 1)]);
      assert.deepEqual(result.soname, evidence("sample.so", 17, 2));
      assert.deepEqual(result.rpath, evidence("/old", 27, 3));
      assert.deepEqual(result.runpath, evidence("$ORIGIN/lib", 32, 4));
    });
  }
}

test("ELF distinguishes an absent dynamic segment from incomplete program headers", () => {
  const { bytes, u16, sizes } = dynamicElf();
  u16(sizes + 4, 1);
  const none = observe(bytes);
  assert.equal(none.status, "observed");
  assert.equal(none.dynamicSegmentPresent, false);
  assert.deepEqual(none.needed, []);
  u16(sizes + 4, 2);
  const partial = observe(bytes.subarray(0, 120));
  assert.equal(partial.status, "partial");
  assert.equal(partial.dynamicSegmentPresent, null);
});

test("ELF rejects an ambiguously mapped string table or an out-of-file table", () => {
  const { bytes, base, strings, segment, word, dynamic, sizes, u16 } = dynamicElf();
  u16(sizes + 4, 3);
  segment(2, 1, strings - 64, base + BigInt(strings), 64);
  const ambiguous = observe(bytes);
  assert.equal(ambiguous.status, "partial");
  assert.match(String(ambiguous.reason), /ambigu/i);
  assert.deepEqual(ambiguous.needed, []);
  u16(sizes + 4, 2);
  word(dynamic + 6 * 16 + 8, 2n ** 60n);
  const invalid = observe(bytes);
  assert.equal(invalid.status, "partial");
  assert.deepEqual(invalid.needed, []);
});

test("ELF never terminates a dependency string outside declared DT_STRSZ", () => {
  const { bytes, dynamic } = dynamicElf();
  bytes.writeBigUInt64LE(15n, dynamic + 6 * 16 + 8);
  const result = observe(bytes);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.needed, [{ value: "libz.so", byteOffset: 513, sizeBytes: 8, entryByteOffset: 256 }]);
  assert.equal(result.soname, null);
});

test("ELF preserves the observed prefix but reports a missing dynamic terminator", () => {
  const { bytes, word, dynamic } = dynamicElf();
  word(dynamic + 7 * 16, 42);
  const result = observe(bytes);
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /terminator/i);
  assert.equal(result.needed?.length, 2);
});
