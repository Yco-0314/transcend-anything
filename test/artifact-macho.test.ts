import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectArtifact } from "../src/artifact-observer.ts";

const profile = "inspect-macho";
const ld = 0x0c;
const id = 0x0d;
const weak = 0x80000018;
const reexport = 0x8000001f;
const upward = 0x80000023;
const lazy = 0x20;
const rpath = 0x8000001c;
const uu = 0x1b;

function words(data: Buffer, offsets: Array<[number, number]>, little: boolean) {
  for (const [offset, value] of offsets) {
    if (little) data.writeUInt32LE(value, offset);
    else data.writeUInt32BE(value, offset);
  }
  return data;
}

function stringCommand(kind: number, value: string, little: boolean, wordSize: number, alternate = false) {
  const offset = kind === rpath ? 12 : alternate ? 28 : 24;
  const bytes = Buffer.from(value);
  const alignment = wordSize / 8;
  const size = Math.ceil((offset + bytes.length + 1) / alignment) * alignment;
  const data = words(Buffer.alloc(size), [[0, kind], [4, size], [8, offset]], little);
  if (kind !== rpath) {
    words(data, [[12, alternate ? 0x1a741800 : 42], [16, 0x00020001], [20, 0x00010200]], little);
    if (alternate) words(data, [[24, 0x09]], little);
  }
  bytes.copy(data, offset);
  return data;
}

function uuidCommand(little: boolean) {
  const data = words(Buffer.alloc(24), [[0, uu], [4, 24]], little);
  Buffer.from("00112233445566778899aabbccddeeff", "hex").copy(data, 8);
  return data;
}

function thin(wordSize: 32 | 64, little: boolean, cpuType: number, cpuSubtype: number, commands: Buffer[]) {
  const body = Buffer.concat(commands);
  const data = words(Buffer.alloc(wordSize === 64 ? 32 : 28), [[0, wordSize === 64 ? 0xfeedfacf : 0xfeedface],
    [4, cpuType], [8, cpuSubtype], [12, 6], [16, commands.length], [20, body.length], [24, 0x84]], little);
  return Buffer.concat([data, body]);
}

function universal(wordSize: 32 | 64, arm: Buffer, x86: Buffer) {
  const data = Buffer.alloc(512 + x86.length);
  words(data, [[0, wordSize === 64 ? 0xcafebabf : 0xcafebabe], [4, 2]], false);
  const stride = wordSize === 64 ? 32 : 20;
  const entries = [[8, 0x0100000c, 0, 128, arm], [8 + stride, 7, 3, 512, x86]] as const;
  for (const [entry, cpuType, cpuSubtype, offset, slice] of entries) {
    words(data, [[entry, cpuType], [entry + 4, cpuSubtype]], false);
    if (wordSize === 64) {
      data.writeBigUInt64BE(BigInt(offset), entry + 8);
      data.writeBigUInt64BE(BigInt(slice.length), entry + 16);
      data.writeUInt32BE(4, entry + 24);
    } else {
      words(data, [[entry + 8, offset], [entry + 12, slice.length], [entry + 16, 4]], false);
    }
    slice.copy(data, offset);
  }
  return data;
}

test("thin Mach-O reads command frames, identities, ordered dylibs, rpaths and UUID across widths and byte orders", () => {
  for (const little of [true, false]) for (const wordSize of [32, 64] as const) {
    const uname = "00112233-4455-6677-8899-aabbccddeeff";
    const name = "@rpath/libSynthetic.dylib";
    const dylibs = [ld, weak, reexport, upward, lazy].map((kind, index) => stringCommand(kind, "@rpath/lib" + index, little, wordSize));
    const declared = [stringCommand(id, name, little, wordSize), ...dylibs,
      stringCommand(rpath, "@loader_path/lib", little, wordSize), uuidCommand(little)];
    const bytes = thin(wordSize, little, 12, 9, declared);
    const output = inspectArtifact(profile, bytes);
    assert.equal(output.status, "observed");
    assert.equal(output.container, "thin");
    const slice = output.slices[0];
    assert.equal(slice.wordSize, wordSize);
    assert.equal(slice.byteOrder, little ? "little" : "big");
    assert.equal(slice.cpuType, 12);
    assert.equal(slice.cpuSubtype, 9);
    assert.equal(slice.fileType, 6);
    assert.equal(slice.flags, 0x84);
    assert.equal(slice.dylibId.name, name);
    assert.equal(slice.dylibId.currentVersion, "2.0.1");
    assert.equal(slice.dylibId.compatibilityVersion, "1.2.0");
    assert.equal(slice.dylibId.timestamp, 42);
    assert.deepEqual(slice.dylibs.map(({ kind, name }) => [kind, name]), [
      ["LC_LOAD_DYLIB", "@rpath/lib0"], ["LC_LOAD_WEAK_DYLIB", "@rpath/lib1"],
      ["LC_REEXPORT_DYLIB", "@rpath/lib2"], ["LC_LOAD_UPWARD_DYLIB", "@rpath/lib3"], ["LC_LAZY_LOAD_DYLIB", "@rpath/lib4"],
    ]);
    assert.equal(slice.rpaths[0].path, "@loader_path/lib");
    assert.equal(slice.uuid, uname);
    assert.equal(slice.commands.length, declared.length);
    for (const [index, command] of slice.commands.entries()) {
      assert.deepEqual(bytes.subarray(command.byteOffset, command.byteOffset + command.sizeBytes), declared[index]);
    }
  }
});

test("newer dylib-use layout exposes declared flag bits separately from timestamp", () => {
  const data = thin(64, true, 0x0100000c, 0, [stringCommand(ld, "@rpath/libDeferred", true, 64, true)]);
  const result = inspectArtifact(profile, data);
  assert.equal(result.status, "observed");
  assert.equal(result.slices[0].dylibs[0].timestamp, null);
  assert.equal(result.slices[0].dylibs[0].useFlags, 9);
});

test("Mach-O selected commands never read beyond their own fields even when the next command is valid", () => {
  const bad = stringCommand(ld, "name", true, 64);
  bad.writeUInt32LE(bad.length, 8);
  const missingNul = stringCommand(rpath, "path", true, 64);
  missingNul.fill(0x71, 12);
  const uuid = uuidCommand(true);
  const future = words(Buffer.alloc(8), [[0, 0x999], [4, 8]], true);
  const bytes = thin(64, true, 0x0100000c, 0, [bad, missingNul, uuid, future]);
  const result = inspectArtifact(profile, bytes);
  assert.equal(result.status, "partial");
  const slice = result.slices[0];
  assert.deepEqual(slice.dylibs, []);
  assert.deepEqual(slice.rpaths, []);
  assert.equal(slice.uuid, "00112233-4455-6677-8899-aabbccddeeff");
  assert.equal(slice.commands.at(-1).value, 0x999);
  assert.match(slice.reason, /LC_LOAD_DYLIB.*LC_RPATH/u);
  const badFrame = Buffer.from(bytes);
  badFrame.writeUInt32LE(0x1000, 36);
  const rejected = inspectArtifact(profile, badFrame);
  assert.equal(rejected.status, "partial");
  assert.deepEqual(rejected.slices[0].commands, []);
});

test("Mach-O accepts 32/64-bit universal containers and validates absolute boundaries", () => {
  const arm = thin(64, true, 0x0100000c, 0, [uuidCommand(true)]);
  const x86 = thin(32, false, 7, 3, [uuidCommand(false)]);
  for (const wordSize of [32, 64] as const) {
    const bytes = universal(wordSize, arm, x86);
    const result = inspectArtifact(profile, bytes);
    assert.equal(result.status, "observed");
    assert.equal(result.container, "universal");
    assert.equal(result.containerWordSize, wordSize);
    assert.equal(result.containerByteOrder, "big");
    assert.deepEqual(result.slices.map(({ byteOffset, wordSize, byteOrder, cpuType }) => [byteOffset, wordSize, byteOrder, cpuType]),
      [[128, 64, "little", 0x0100000c], [512, 32, "big", 7]]);
    assert.equal(result.slices[1].commands[0].byteOffset, 540);
    assert.equal(inspectArtifact(profile, bytes.subarray(0, -1)).status, "partial");
  }
  const overlaps = universal(32, arm, x86);
  overlaps.writeUInt32BE(144, 36);
  const missing = inspectArtifact(profile, overlaps);
  assert.equal(missing.status, "partial");
  assert.match(missing.reason, /overlap/u);
  assert.equal(missing.slices.some((slice) => slice.uuid !== undefined && slice.uuid !== null), false);
});

test("Mach-O rejects mismatched universal slice identities and excessive command inventories", () => {
  const arm = thin(64, true, 0x0100000c, 0, []);
  const x86 = thin(32, false, 7, 3, []);
  const mismatch = universal(32, arm, x86);
  mismatch.writeUInt32BE(0x01000007, 8);
  assert.match(inspectArtifact(profile, mismatch).reason, /CPU identity/u);

  const command = words(Buffer.alloc(8), [[0, 0x999], [4, 8]], true);
  const large = thin(64, true, 0x0100000c, 0, Array(1025).fill(command));
  const result = inspectArtifact(profile, large);
  assert.equal(result.status, "partial");
  assert.equal(result.slices[0].commands.length, 1024);
  assert.match(result.reason, /command limit/u);
  assert.equal(inspectArtifact(profile, Buffer.from("ordinary bytes")).status, "unrecognized");
});
