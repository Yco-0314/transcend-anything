import assert from "node:assert/strict";
import { test } from "node:test";
import { observePe } from "../src/artifact-pe.ts";

const coff = 0x84;
const optional = coff + 20;
const descriptor = 0x200;
const lookup = 0x260;
const dllName = 0x2a0;
const hint = 0x2c0;
const delayDescriptor = 0x300;
const delayLookup = 0x350;
const delayDll = 0x380;
const delayHint = 0x3a0;
const delayAddressTable = 0x3c0;

function importImage(bits: 32 | 64) {
  const bytes = Buffer.alloc(0x400);
  const plus = bits === 64;
  const directory = optional + (plus ? 112 : 96);
  const section = directory + 16 * 8;
  const rva = (offset: number) => offset - descriptor + 0x1000;
  const width = plus ? 8 : 4;
  bytes.write("MZ", 0, "ascii");
  bytes.writeUInt32LE(coff - 4, 0x3c);
  bytes.write("PE\0\0", coff - 4, "ascii");
  bytes.writeUInt16LE(plus ? 0x8664 : 0x014c, coff);
  bytes.writeUInt16LE(1, coff + 2);
  bytes.writeUInt16LE(section - optional, coff + 16);
  bytes.writeUInt16LE(plus ? 0x20b : 0x10b, optional);
  bytes.writeUInt32LE(16, directory - 4);
  bytes.writeUInt32LE(rva(descriptor), directory + 8);
  bytes.writeUInt32LE(40, directory + 12);
  bytes.write(".idata", section, "ascii");
  bytes.writeUInt32LE(bytes.length - descriptor, section + 8);
  bytes.writeUInt32LE(rva(descriptor), section + 12);
  bytes.writeUInt32LE(bytes.length - descriptor, section + 16);
  bytes.writeUInt32LE(descriptor, section + 20);
  bytes.writeUInt32LE(plus ? rva(lookup) : 0, descriptor);
  bytes.writeUInt32LE(rva(dllName), descriptor + 12);
  bytes.writeUInt32LE(rva(lookup), descriptor + 16);
  bytes.writeUInt32LE(rva(hint), lookup);
  if (plus) bytes.writeBigUInt64LE((1n << 63n) | 42n, lookup + width);
  else bytes.writeUInt32LE(0x8000002a, lookup + width);
  bytes.write("example.dll\0", dllName, "ascii");
  bytes.writeUInt16LE(12, hint);
  bytes.write("ExampleFunction\0", hint + 2, "ascii");
  return { bytes, directory, section, rva };
}

function delayImage(bits: 32 | 64) {
  const image = importImage(bits);
  const { bytes, directory, rva } = image;
  bytes.writeUInt32LE(rva(delayDescriptor), directory + 13 * 8);
  bytes.writeUInt32LE(64, directory + 13 * 8 + 4);
  bytes.writeUInt32LE(1, delayDescriptor);
  bytes.writeUInt32LE(rva(delayDll), delayDescriptor + 4);
  bytes.writeUInt32LE(rva(0x3e0), delayDescriptor + 8);
  bytes.writeUInt32LE(rva(delayAddressTable), delayDescriptor + 12);
  bytes.writeUInt32LE(rva(delayLookup), delayDescriptor + 16);
  bytes.writeUInt32LE(rva(delayHint), delayLookup);
  if (bits === 64) bytes.writeBigUInt64LE((1n << 63n) | 23n, delayLookup + 8);
  else bytes.writeUInt32LE(0x80000017, delayLookup + 4);
  bytes.write("deferred.dll\0", delayDll, "ascii");
  bytes.writeUInt16LE(30, delayHint);
  bytes.write("DeferredFunc\0", delayHint + 2, "ascii");
  return image;
}

test("observes named and ordinal PE imports with byte evidence in both word widths", () => {
  for (const bits of [32, 64] as const) {
    const { bytes } = importImage(bits);
    const result = observePe(bytes, "inspect-pe-imports");
    assert.equal(result.status, "observed");
    assert.equal(result.delayImportsPresent, false);
    assert.deepEqual(result.imports, [{
      dll: "example.dll",
      descriptorByteOffset: descriptor,
      dllNameByteOffset: dllName,
      dllNameSizeBytes: 12,
      lookupSource: bits === 64 ? "import-lookup-table" : "import-address-table",
      symbols: [
        { kind: "named", name: "ExampleFunction", hint: 12, lookupByteOffset: lookup, nameByteOffset: hint + 2, nameSizeBytes: 16 },
        { kind: "ordinal", ordinal: 42, lookupByteOffset: lookup + bits / 8 },
      ],
    }]);
  }
});

test("observes empty PE import inventories when both data directories are absent", () => {
  const { bytes, directory } = importImage(64);
  bytes.fill(0, directory + 8, directory + 16);
  const result = observePe(bytes, "inspect-pe-imports");
  assert.equal(result.status, "observed");
  assert.deepEqual(result.imports, []);
  assert.equal(result.delayImportsStatus, "observed");
  assert.equal(result.delayImportsPresent, false);
  assert.deepEqual(result.delayImports, []);
});

test("observes separate RVA-based delay imports in both PE word widths", () => {
  for (const bits of [32, 64] as const) {
    const { bytes } = delayImage(bits);
    const result = observePe(bytes, "inspect-pe-imports");
    assert.equal(result.status, "observed");
    assert.equal(result.delayImportsStatus, "observed");
    assert.equal(result.delayImportsPresent, true);
    assert.equal((result.imports as unknown[]).length, 1);
    assert.deepEqual(result.delayImports, [{
      dll: "deferred.dll", descriptorByteOffset: delayDescriptor, dllNameByteOffset: delayDll, dllNameSizeBytes: 13,
      attributes: 1, addressMode: "rva", lookupSource: "delay-import-name-table",
      symbols: [
        { kind: "named", name: "DeferredFunc", hint: 30, lookupByteOffset: delayLookup, nameByteOffset: delayHint + 2, nameSizeBytes: 13 },
        { kind: "ordinal", ordinal: 23, lookupByteOffset: delayLookup + bits / 8 },
      ],
    }]);
  }
});

test("marks legacy VA and reserved delay attributes as partial without obscuring ordinary imports", () => {
  for (const [attributes, reason] of [[0, /legacy VA/i], [3, /reserved attributes/i]] as const) {
    const { bytes } = delayImage(32);
    bytes.writeUInt32LE(attributes, delayDescriptor);
    const result = observePe(bytes, "inspect-pe-imports");
    assert.equal(result.status, "partial");
    assert.equal(result.delayImportsPresent, true);
    assert.equal(result.delayImportsStatus, "partial");
    assert.match(String(result.reason), reason);
    assert.deepEqual(result.delayImports, []);
    assert.equal((result.imports as unknown[]).length, 1);
  }
});

test("does not decode a delay import address table when the name table is absent", () => {
  const { bytes, rva } = delayImage(64);
  bytes.writeUInt32LE(0, delayDescriptor + 16);
  bytes.writeUInt32LE(rva(delayHint), delayAddressTable);
  const result = observePe(bytes, "inspect-pe-imports");
  assert.equal(result.status, "partial");
  assert.equal(result.delayImportsStatus, "partial");
  assert.match(String(result.reason), /delay import name table.+bounded/i);
  assert.deepEqual((result.delayImports as { symbols: unknown[] }[])[0].symbols, []);
});

test("preserves bounded delay imports when the descriptor terminator is outside the directory", () => {
  const { bytes, directory } = delayImage(64);
  bytes.writeUInt32LE(32, directory + 13 * 8 + 4);
  const result = observePe(bytes, "inspect-pe-imports");
  assert.equal(result.status, "partial");
  assert.equal(result.delayImportsStatus, "partial");
  assert.match(String(result.reason), /delay import descriptor.+terminator/i);
  assert.equal((result.delayImports as unknown[]).length, 1);
});

test("reports a bound PE import address table without claiming symbol evidence", () => {
  const { bytes } = importImage(32);
  bytes.writeUInt32LE(0xffffffff, descriptor + 4);
  const result = observePe(bytes, "inspect-pe-imports");
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /bound import address table/i);
  assert.deepEqual((result.imports as { symbols: unknown[] }[])[0].symbols, []);
});

test("preserves observed imports when the declared descriptor table is unterminated", () => {
  const { bytes, directory } = importImage(64);
  bytes.writeUInt32LE(20, directory + 12);
  const result = observePe(bytes, "inspect-pe-imports");
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /descriptor.+terminator/i);
  assert.equal((result.imports as unknown[]).length, 1);
});

test("rejects a PE import directory whose RVA overlaps multiple sections", () => {
  const { bytes, section } = importImage(64);
  bytes.writeUInt16LE(2, coff + 2);
  bytes.copy(bytes, section + 40, section, section + 40);
  const result = observePe(bytes, "inspect-pe-imports");
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /import directory.+unambiguous/i);
  assert.deepEqual(result.imports, []);
});

test("rejects a name that would cross a PE section boundary and reserved thunk bits", () => {
  const { bytes, section, rva } = importImage(64);
  bytes.writeUInt32LE(hint + 5 - descriptor, section + 8);
  bytes.writeBigUInt64LE((1n << 63n) | (1n << 20n) | 42n, lookup + 8);
  bytes.writeBigUInt64LE((1n << 40n) | BigInt(rva(hint)), lookup + 16);
  const result = observePe(bytes, "inspect-pe-imports");
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /import name.+bounded/i);
  assert.match(String(result.reason), /reserved/i);
  assert.deepEqual((result.imports as { symbols: unknown[] }[])[0].symbols, []);
});
