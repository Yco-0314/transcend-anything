import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { observeElf } from "../src/artifact-elf.ts";
import { artifactCapabilities, captureArtifact, readArtifactCapture } from "../src/artifact-capture.ts";
import { elfWithFunctionReferences } from "./fixtures/elf-symbols.ts";

const capability = "inspect-elf-symbols";

for (const bits of [32, 64] as const) {
  for (const little of [true, false]) {
    test(`ELF${bits} ${little ? "little" : "big"} endian reports byte-backed functions and static references`, () => {
      const fixture = elfWithFunctionReferences(bits, little);
      const { stringOffset, symbolOffset, symbolEntryBytes, relocationOffset, relocationEntryBytes } = fixture;
      const result = observeElf(fixture.bytes, capability);
      assert.equal(result.status, "observed");
      assert.equal(result.symbolTables, 1);
      const functionFact = (name: string, binding: string, symbolIndex: number, nameOffset: number,
          defined: boolean, value: string, size: string) => ({
        name, binding, defined, sectionIndex: defined ? 1 : 0, sectionName: defined ? ".text" : null,
        value, size, symbolTableIndex: 2, symbolTableName: ".symtab", symbolIndex,
        entryByteOffset: symbolOffset + symbolIndex * symbolEntryBytes,
        nameByteOffset: stringOffset + nameOffset, nameSizeBytes: Buffer.byteLength(name) + 1,
        version: null, versionIndex: null, versionHidden: null, defaultVersion: null,
      });
      assert.deepEqual(result.functions, [
        functionFact("main", "global", 1, 1, true, "0x1000", "0x10"),
        functionFact("helper", "local", 2, 6, true, "0x1010", "0x8"),
        functionFact("puts", "global", 3, 13, false, "0x0", "0x0"),
      ]);
      const reference = (name: string, symbolIndex: number, index: number, offset: string, type: number, addend: string | null) => ({
        name, targetType: "function", targetSectionIndex: 1, targetSectionName: ".text", relocationType: type, offset, addend,
        symbolTableIndex: 2, symbolIndex, entryByteOffset: relocationOffset + index * relocationEntryBytes,
      });
      assert.deepEqual(result.references, [
        reference("helper", 2, 0, "0x1004", 7, bits === 64 ? "-4" : null),
        reference("puts", 3, 1, "0x1008", 8, bits === 64 ? "4" : null),
      ]);
    });
  }
}

test("an invalid function name is partial and cannot manufacture a reference target", () => {
  const fixture = elfWithFunctionReferences();
  const bytes = Buffer.from(fixture.bytes);
  bytes.writeUInt32LE(0xffff, fixture.symbolOffset + 2 * fixture.symbolEntryBytes);
  const result = observeElf(bytes, capability);
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /name|string/i);
  assert.deepEqual(result.functions?.map((fact: {name:string}) => fact.name), ["main", "puts"]);
  assert.deepEqual(result.references?.map((fact: {name:string}) => fact.name), ["puts"]);
});

test("an out-of-range relocation symbol is partial and preserves unrelated valid evidence", () => {
  const fixture = elfWithFunctionReferences();
  const bytes = Buffer.from(fixture.bytes);
  bytes.writeBigUInt64LE((99n << 32n) | 7n, fixture.relocationOffset + 8);
  const result = observeElf(bytes, capability);
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /outside|symbol table/i);
  assert.equal(result.functions?.length, 3);
  assert.deepEqual(result.references?.map((fact: {name:string}) => fact.name), ["puts"]);
});

test("an absent section table proves an empty symbol observation rather than inventing facts", () => {
  const fixture = elfWithFunctionReferences();
  const bytes = Buffer.from(fixture.bytes);
  bytes.writeBigUInt64LE(0n, 40);
  bytes.writeUInt16LE(0, 60);
  bytes.writeUInt16LE(0, 62);
  const result = observeElf(bytes, capability);
  assert.equal(result.status, "observed");
  assert.equal(result.symbolTables, 0);
  assert.deepEqual(result.functions, []);
  assert.deepEqual(result.references, []);
});

test("a named undefined notype symbol remains a reference without becoming a function", () => {
  const fixture = elfWithFunctionReferences();
  const bytes = Buffer.from(fixture.bytes);
  const puts = fixture.symbolOffset + 3 * fixture.symbolEntryBytes;
  bytes[puts + 4] = 0x10;
  const result = observeElf(bytes, capability);
  assert.equal(result.status, "observed");
  assert.deepEqual(result.functions?.map((fact: {name:string}) => fact.name), ["main", "helper"]);
  assert.deepEqual(result.references?.map((fact: {name:string;targetType:string}) => [fact.name, fact.targetType]), [
    ["helper", "function"], ["puts", "notype"],
  ]);
});

test("ELF symbol evidence is listed, captured and replayed after the source is removed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-elf-symbols-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.ok((await artifactCapabilities()).capabilities.some(({ id }) => id === capability));
  const target = join(root, "functions.o");
  await writeFile(target, elfWithFunctionReferences().bytes);
  const saved = await captureArtifact(root, capability, target);
  const evidence = JSON.parse(saved.raw);
  assert.equal(evidence.observation.functions.length, 3);
  assert.equal(evidence.observation.references.length, 2);
  await rm(target);
  const replayed = await readArtifactCapture(saved.runDirectory);
  assert.equal(replayed.raw, saved.raw);
  assert.deepEqual(replayed.capture, saved.capture);
});

test("SHT_DYNSYM preserves functions and references under its exact table name", () => {
  const fixture = elfWithFunctionReferences(64, true, true);
  const result = observeElf(fixture.bytes, capability);
  assert.equal(result.status, "observed");
  assert.equal(result.symbolTables, 1);
  assert.deepEqual(result.functions?.map((fact: {name:string;symbolTableName:string}) => [fact.name, fact.symbolTableName]), [
    ["main", ".dynsym"], ["helper", ".dynsym"], ["puts", ".dynsym"],
  ]);
  assert.deepEqual(result.references?.map((fact: {name:string;targetType:string}) => [fact.name, fact.targetType]), [
    ["helper", "function"], ["puts", "function"],
  ]);
});

test("a dynamic relocation with an invalid symbol link remains partial", () => {
  const fixture = elfWithFunctionReferences(64, true, true);
  const bytes = Buffer.from(fixture.bytes);
  const relocationHeader = fixture.sectionOffset + 4 * fixture.sectionEntryBytes;
  bytes.writeUInt32LE(99, relocationHeader + 40);
  const result = observeElf(bytes, capability);
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /linked symbol table|unavailable/i);
  assert.deepEqual(result.references, []);
});

test("dynamic exports include defined global functions and objects with byte evidence", () => {
  const fixture = elfWithFunctionReferences(64, true, true);
  const result = observeElf(fixture.bytes, capability);
  const fact = (name: string, type: string, symbolIndex: number, nameOffset: number, size: string) => ({
    name, type, binding: "global", visibility: "default", value: "0x1000", size,
    sectionIndex: 1, sectionName: ".text", symbolTableIndex: 2, symbolIndex,
    entryByteOffset: fixture.symbolOffset + symbolIndex * fixture.symbolEntryBytes,
    nameByteOffset: fixture.stringOffset + nameOffset, nameSizeBytes: Buffer.byteLength(name) + 1,
    version: null, versionIndex: null, versionHidden: null, defaultVersion: null,
  });
  assert.deepEqual(result.exports, [
    fact("main", "function", 1, 1, "0x10"),
    fact("value", "object", 4, 18, "0x4"),
  ]);
});

test("hidden dynamic symbols are not default exports", () => {
  const fixture = elfWithFunctionReferences(64, true, true);
  const bytes = Buffer.from(fixture.bytes);
  bytes[fixture.symbolOffset + fixture.symbolEntryBytes + 5] = 2;
  const result = observeElf(bytes, capability);
  assert.deepEqual(result.exports?.map((fact: {name:string}) => fact.name), ["value"]);
});

test("an ordinary symbol table does not invent dynamic exports", () => {
  const result = observeElf(elfWithFunctionReferences().bytes, capability);
  assert.deepEqual(result.exports, []);
});

test("weak and unique dynamic exports retain protected visibility", () => {
  const fixture = elfWithFunctionReferences(64, true, true);
  const bytes = Buffer.from(fixture.bytes);
  const main = fixture.symbolOffset + fixture.symbolEntryBytes;
  const value = fixture.symbolOffset + 4 * fixture.symbolEntryBytes;
  bytes[main + 4] = 0x22;
  bytes[main + 5] = 3;
  bytes[value + 4] = 0xa1;
  bytes[value + 5] = 3;
  const result = observeElf(bytes, capability);
  assert.deepEqual(result.exports?.map((fact: {name:string;binding:string;visibility:string}) =>
    [fact.name, fact.binding, fact.visibility]), [
    ["main", "weak", "protected"], ["value", "unique", "protected"],
  ]);
});

test("GNU version definitions distinguish default and hidden versions of one export", () => {
  const fixture = elfWithFunctionReferences(64, true, true, true);
  const result = observeElf(fixture.bytes, capability);
  assert.equal(result.status, "observed");
  assert.deepEqual(result.versionDefinitions, [
    { name: "V1", index: 2, base: false, entryByteOffset: fixture.versionDefinitionOffset,
      nameByteOffset: fixture.stringOffset + 24, nameSizeBytes: 3 },
    { name: "V2", index: 3, base: false, entryByteOffset: fixture.versionDefinitionOffset + 28,
      nameByteOffset: fixture.stringOffset + 27, nameSizeBytes: 3 },
  ]);
  assert.deepEqual(result.exports?.map((fact: {name:string;version:string|null;versionIndex:number|null;
      versionHidden:boolean|null;defaultVersion:boolean|null}) =>
    [fact.name, fact.version, fact.versionIndex, fact.versionHidden, fact.defaultVersion]), [
    ["main", "V1", 2, false, true],
    ["value", null, null, null, null],
    ["main", "V2", 3, true, false],
  ]);
});

test("an unknown GNU version definition cannot earn a default-version claim", () => {
  const fixture = elfWithFunctionReferences(64, true, true, true);
  const bytes = Buffer.from(fixture.bytes);
  bytes.writeUInt16LE(9, fixture.versionOffset + 2);
  const result = observeElf(bytes, capability);
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /version definition/i);
  assert.deepEqual(result.exports?.map((fact: {name:string;version:string|null;defaultVersion:boolean|null}) =>
    [fact.name, fact.version, fact.defaultVersion]), [
    ["main", null, null], ["value", null, null], ["main", "V2", false],
  ]);
});

test("versioned dynamic exports replay after the original input is removed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-elf-versions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "versioned.so");
  await writeFile(target, elfWithFunctionReferences(64, true, true, true).bytes);
  const saved = await captureArtifact(root, capability, target);
  await rm(target);
  const replayed = await readArtifactCapture(saved.runDirectory);
  assert.equal(replayed.raw, saved.raw);
  assert.equal(JSON.parse(replayed.raw).observation.versionDefinitions.length, 2);
});

test("GNU version requirements link a library and version to every associated symbol", () => {
  const fixture = elfWithFunctionReferences(64, true, true, true);
  const result = observeElf(fixture.bytes, capability);
  assert.equal(result.status, "observed");
  assert.deepEqual(result.versionRequirements, [{
    library: "LIBC", name: "V2", index: 3, flags: 0,
    entryByteOffset: fixture.versionNeedOffset, auxEntryByteOffset: fixture.versionNeedOffset + 16,
    libraryByteOffset: fixture.stringOffset + 30, librarySizeBytes: 5,
    nameByteOffset: fixture.stringOffset + 27, nameSizeBytes: 3,
    symbolTableIndex: 2, symbols: [{ symbolIndex: 3, name: "puts" }, { symbolIndex: 5, name: "main" }],
  }]);
  const puts = result.functions?.find((fact: {name:string}) => fact.name === "puts");
  assert.deepEqual([puts.version, puts.versionIndex, puts.versionHidden, puts.defaultVersion], ["V2", 3, true, false]);
});

test("a truncated GNU version auxiliary chain remains partial without discarding valid evidence", () => {
  const fixture = elfWithFunctionReferences(64, true, true, true);
  const bytes = Buffer.from(fixture.bytes);
  bytes.writeUInt16LE(2, fixture.versionNeedOffset + 2);
  const result = observeElf(bytes, capability);
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /auxiliary chain|requirement/i);
  assert.equal(result.versionRequirements?.length, 1);
  assert.deepEqual(result.versionRequirements?.[0].symbols.map((row: {name:string}) => row.name), ["puts", "main"]);
});
