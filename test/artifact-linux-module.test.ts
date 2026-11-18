import assert from "node:assert/strict";
import { test } from "node:test";
import { observeElf } from "../src/artifact-elf.ts";
import { elfWithReadOnlyData } from "./fixtures/elf.ts";

import { moduleElf, sectionNames } from "./fixtures/linux-module.ts";

const observe = (bytes: Buffer) => observeElf(bytes, "inspect-linux-module");
for (const bits of [32, 64]) for (const little of [true, false]) {
  test(`ELF${bits} ${little ? "little" : "big"} endian module reports declarations and original bytes in order`, () => {
    const data = Buffer.from("\0\0alias=one\0alias=two\0depends=\0\0description=é=測\nline\0");
    const { bytes, start } = moduleElf(data, bits, little);
    const result = observe(bytes);
    assert.equal(result.status, "observed");
    assert.equal(result.format, "linux-module");
    assert.equal(result.bits, bits);
    assert.deepEqual(result.section, { index: 2, byteOffset: start, sizeBytes: data.length });
    assert.deepEqual(result.entries, [
      ["alias", "one"], ["alias", "two"], ["depends", ""], ["description", "é=測\nline"],
    ].map(([key, value]) => {
      const record = Buffer.from(key + "=" + value + "\0");
      return { key, value, byteOffset: start + data.indexOf(record), sizeBytes: record.length };
    }));
  });
}

test("recognition requires a relocatable ELF with a named module section", () => {
  const data = Buffer.from("license=MIT\0");
  const { bytes, u16, sizes } = moduleElf(data);
  assert.equal(observe(data).status, "unrecognized");
  assert.equal(observe(elfWithReadOnlyData).status, "unrecognized");
  u16(16, 2);
  assert.equal(observe(bytes).status, "unrecognized");
  u16(16, 1);
  u16(sizes + 10, 0);
  assert.equal(observe(bytes).status, "partial");
  assert.equal(observe(bytes.subarray(0, 37)).status, "partial");
});

test("a named empty module metadata section is observed and bytes after the declared end never terminate a record", () => {
  const data = Buffer.from("a=b\0key=value\0");
  const { bytes, start, section } = moduleElf(data);
  section(2, ".modinfo", 1, start, data.length - 1);
  const truncated = observe(bytes);
  assert.equal(truncated.status, "partial");
  assert.deepEqual(truncated.entries, [{ key: "a", value: "b", byteOffset: start, sizeBytes: 4 }]);
  section(2, ".modinfo", 1, start, 0);
  const empty = observe(bytes);
  assert.equal(empty.status, "observed");
  assert.deepEqual(empty.entries, []);
});

test("malformed records are partial and valid later declarations retain their own byte boundaries", () => {
  const data = Buffer.concat([Buffer.from("garbage\0=empty-key\0bad="), Buffer.from([0xff]), Buffer.from("\0license=GPL\0")]);
  const { bytes, start } = moduleElf(data);
  const result = observe(bytes);
  assert.equal(result.status, "partial");
  assert.deepEqual(result.entries, [{ key: "license", value: "GPL", byteOffset: start + data.indexOf("license="), sizeBytes: 12 }]);
});

test("duplicate, aliased, compressed, NOBITS and out-of-file sections cannot supply declarations", () => {
  const data = Buffer.from("license=MIT\0");
  const { bytes, start, section, header } = moduleElf(data, 64, true, 4);
  function rejected() {
    const result = observe(bytes);
    assert.equal(result.status, "partial");
    assert.deepEqual(result.entries, []);
  }
  section(2, ".modinfo", 1, start, data.length);
  rejected();
  section(2, ".rodata", 1, start + 1, 3);
  rejected();
  section(2, ".rodata", 1, start, 0);
  section(3, ".modinfo", 1, start, data.length, 0x800);
  rejected();
  section(3, ".modinfo", 8, start, data.length);
  rejected();
  section(3, ".modinfo", 1, start, data.length + 1);
  rejected();
  section(3, ".modinfo", 1, header + 4, 10);
  rejected();
});

test("finds module metadata beyond the ordinary ELF listing budget", () => {
  const { bytes } = moduleElf(Buffer.from("name=wide\0"), 64, true, 1200);
  const result = observe(bytes);
  assert.equal(result.status, "observed");
  assert.equal(result.section.index, 1199);
});

test("unrelated section names need no Unicode decoding or display-length limit", () => {
  const long = ".debug_" + "x".repeat(2048);
  const namesWithBinary = Buffer.concat([sectionNames, Buffer.from(long + "\0.modinfo.other\0.o"), Buffer.from([0xff, 0])]);
  const data = Buffer.from("name=sample\0");
  const { bytes, section, start } = moduleElf(data, 64, true, 6, namesWithBinary);
  section(2, long, 1, start, 0);
  section(3, ".modinfo.other", 1, start, 0);
  section(4, ".o", 1, start, 0);
  assert.equal(observe(bytes).status, "observed");
  bytes[start - 1] = 0xff;
  assert.equal(observe(bytes).status, "partial");
});

test("module record and section budgets bound decoding, preserve complete evidence and report incompleteness", () => {
  const tooLong = Buffer.from("a=" + "z".repeat(16 * 1024) + "\0b=kept\0");
  const long = observe(moduleElf(tooLong).bytes);
  assert.equal(long.status, "partial");
  assert.equal(long.entries.length, 1);
  assert.equal(long.entries[0].key, "b");
  const many = observe(moduleElf(Buffer.from("a=b\0".repeat(16_385))).bytes);
  assert.equal(many.status, "partial");
  assert.equal(many.entries.length, 16_384);
  const tooBig = Buffer.alloc(4 * 1024 * 1024 + 16);
  tooBig.write("a=b\0");
  tooBig.write("c=d\0", 4 * 1024 * 1024);
  const chunk = observe(moduleElf(tooBig).bytes);
  assert.equal(chunk.status, "partial");
  assert.equal(chunk.entries.length, 1);
});
