import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { observeNativeLanguages } from "../src/native-language.ts";

const darwinOnly = { skip: process.platform !== "darwin" };

function findCommand(bytes: Buffer, id: number) {
  let at = 32;
  for (let i = 0; i < bytes.readUInt32LE(16); i++) {
    if (bytes.readUInt32LE(at) === id) return at;
    at += bytes.readUInt32LE(at + 4);
  }
  return null;
}

test("recovers Swift stored properties and enum cases from a stripped dylib", darwinOnly, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ta-lang-swift-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "Study.swift"), [
    "public struct Meter { public let count: Int32; public var speed: Double }",
    "public enum State { case stopped, running(Int) }",
  ].join("\n"));
  execFileSync("xcrun", ["swiftc", "-emit-library", "-module-name", "FieldStudy", "Study.swift", "-o", "Study.dylib"], { cwd: dir });
  execFileSync("xcrun", ["strip", "-x", "Study.dylib"], { cwd: dir });
  const bytes = readFileSync(join(dir, "Study.dylib"));
  const result = observeNativeLanguages(bytes);
  assert.equal(result.status, "observed", result.reason);
  const meter = result.swiftTypes.find((x) => x.name === "Meter");
  assert.deepEqual(meter?.members.map(({ name, kind }) => [name, kind]), [["count", "let"], ["speed", "var"]]);
  assert.equal(meter?.kind, "struct");
  for (const field of meter!.members) {
    assert.equal(bytes.toString("utf8", field.nameByteOffset, field.nameByteOffset + field.name.length), field.name);
  }
  const state = result.swiftTypes.find((x) => x.name === "State");
  assert.equal(state?.kind, "enum");
  assert.deepEqual(state?.members.map((x) => [x.name, x.kind]).sort(), [["running", "case"], ["stopped", "case"]]);
  const namespace = Buffer.from(bytes);
  const typeTable = namespace.indexOf(Buffer.from("__swift5_types\0", "ascii"));
  namespace.write("__FAKE", typeTable + 16);
  assert.equal(observeNativeLanguages(namespace).status, "partial");
  assert.deepEqual(observeNativeLanguages(namespace).swiftTypes, []);
  const displaced = Buffer.from(bytes);
  displaced.writeUInt32LE(displaced.readUInt32LE(typeTable + 48) - 1, typeTable + 48);
  assert.equal(observeNativeLanguages(displaced).status, "partial");
  assert.deepEqual(observeNativeLanguages(displaced).swiftTypes, []);
  const broken = Buffer.from(bytes);
  broken.writeInt32LE(0x7fffffff, meter!.recordByteOffset);
  const truncated = observeNativeLanguages(broken);
  assert.equal(truncated.status, "partial");
  assert.deepEqual(truncated.swiftTypes.map((x) => x.name), ["State"]);
});

test("recovers Objective-C owners, dispatch and inheritance across object symbols and stripped runtime metadata", darwinOnly, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ta-lang-objc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "Owner.m"), [
    "__attribute__((objc_root_class)) @interface TAThermometer",
    "- (int)reading:(int)index; + (int)scale; @end",
    "@implementation TAThermometer",
    "- (int)reading:(int)index { return index+1; } + (int)scale { return 2; } @end",
    "@interface TASensor : TAThermometer @end @implementation TASensor @end",
    "@interface TAThermometer(Extra) - (int)offset; @end",
    "@implementation TAThermometer(Extra) - (int)offset { return 3; } @end",
  ].join("\n"));
  execFileSync("xcrun", ["clang", "-c", "Owner.m", "-o", "Owner.o"], { cwd: dir });
  const bytes = readFileSync(join(dir, "Owner.o"));
  const result = observeNativeLanguages(bytes);
  assert.equal(result.status, "observed", result.reason);
  assert.deepEqual(result.objcMethods.map((x) => [x.dispatch, x.owner, x.category, x.selector]).sort(), [
    ["class", "TAThermometer", null, "scale"], ["instance", "TAThermometer", null, "reading:"],
    ["instance", "TAThermometer", "Extra", "offset"],
  ].sort());
  for (const method of result.objcMethods) {
    assert.equal(bytes.toString("utf8", method.nameByteOffset, bytes.indexOf(0, method.nameByteOffset)), method.symbol);
    assert.ok(method.implementationByteOffset >= 0 && method.implementationByteOffset < bytes.length);
  }
  assert.deepEqual(result.objcClasses, []); // MH_OBJECT addresses still require linker relocations.
  // Both dylibs discard local implementation symbols. Method ownership must come from class and metaclass records.
  for (const flags of [[], ["-Wl,-no_fixup_chains"]]) {
    execFileSync("xcrun", ["clang", "-dynamiclib", "Owner.m", "-lobjc", ...flags, "-o", "Owner.dylib"], { cwd: dir });
    execFileSync("xcrun", ["strip", "-x", "Owner.dylib"], { cwd: dir });
    const stripped = readFileSync(join(dir, "Owner.dylib"));
    const runtime = observeNativeLanguages(stripped);
    assert.equal(runtime.status, "observed", runtime.reason);
    assert.deepEqual(runtime.objcMethods, []);
    const owner = runtime.objcClasses.find((c) => c.name === "TAThermometer");
    assert.ok(owner);
    assert.equal(owner.superclassStatus, "root");
    const child = runtime.objcClasses.find((c) => c.name === "TASensor");
    assert.equal(child?.superclassStatus, "local");
    assert.equal(child?.superclass, "TAThermometer");
    assert.deepEqual(owner.methods.map((m) => [m.dispatch, m.selector]).sort(), [
      ["class", "scale"], ["instance", "offset"], ["instance", "reading:"],
    ]);
    for (const m of owner.methods) {
      assert.equal(stripped.toString("utf8", m.nameByteOffset, stripped.indexOf(0, m.nameByteOffset)), m.selector);
      assert.ok(m.typeEncoding.startsWith("i"));
      assert.ok(m.implementationByteOffset < stripped.length);
    }
    const omitted = Buffer.from(stripped);
    const fixups = findCommand(omitted, 0x80000034);
    if (fixups !== null) {
      const payload = omitted.readUInt32LE(fixups + 8);
      const starts = payload + omitted.readUInt32LE(payload + 4);
      // The compiler's class list is the first section in __DATA_CONST (segment 1).
      const seg = starts + omitted.readUInt32LE(starts + 8);
      assert.equal(omitted.readUInt16LE(seg + 22), 0);
      omitted.writeUInt16LE(0xffff, seg + 22); // erase the actual class-list page start
      const unterminated = Buffer.from(stripped);
      const last = Math.max(...runtime.objcClasses.map((c) => c.classListByteOffset));
      unterminated.writeBigUInt64LE(unterminated.readBigUInt64LE(last) | (0xfffn << 51n), last);
      assert.equal(observeNativeLanguages(unterminated).status, "partial");
      assert.deepEqual(observeNativeLanguages(unterminated).objcClasses, []);
    } else {
      const info = findCommand(omitted, 0x80000022);
      assert.notEqual(info, null);
      const stream = omitted.readUInt32LE(info! + 8);
      // Simulate no rebases being declared while all apparent runtime addresses remain intact.
      omitted.fill(0, stream, stream + omitted.readUInt32LE(info! + 12));
      // The offset operand of SET_SEGMENT_AND_OFFSET_ULEB ends mid-integer.
      const truncatedOffset = Buffer.from(stripped);
      truncatedOffset.writeUInt32LE(2, info! + 12);
      truncatedOffset.set([0x20, 0x80], stream);
      assert.equal(observeNativeLanguages(truncatedOffset).status, "partial");
      assert.deepEqual(observeNativeLanguages(truncatedOffset).objcClasses, []);
    }
    assert.equal(observeNativeLanguages(omitted).status, "partial");
    assert.deepEqual(observeNativeLanguages(omitted).objcClasses, []);
    const corrupt = Buffer.from(stripped);
    corrupt.writeInt32LE(0x7ffffffc, owner.methods[0].recordByteOffset);
    const damaged = observeNativeLanguages(corrupt);
    assert.equal(damaged.status, "partial");
    assert.ok(!damaged.objcClasses.some((c) => c.name === "TAThermometer"));
  }

});

test("distinguishes non-Mach-O, a damaged thin header and unsupported fat images", () => {
  assert.equal(observeNativeLanguages(Buffer.from("ELF")).status, "unrecognized");
  assert.equal(observeNativeLanguages(Buffer.from("cffaedfe", "hex")).status, "partial");
  assert.equal(observeNativeLanguages(Buffer.from("cafebabe00000000", "hex")).status, "partial");
});

test("on any platform a method needs both a defined instruction symbol and a valid section location", () => {
  const symbol = "-[Counter next]";
  const binary = Buffer.alloc(32 + 152 + 24 + 4 + 16 + 2 + symbol.length);
  binary.writeUInt32LE(0xfeedfacf, 0);
  binary.writeUInt32LE(1, 12);
  binary.writeUInt32LE(2, 16);
  binary.writeUInt32LE(176, 20);
  const seg = 32;
  const section = seg + 72;
  const sym = seg + 152;
  const code = sym + 24;
  const entry = code + 4;
  const strings = entry + 16;
  binary.writeUInt32LE(0x19, seg);
  binary.writeUInt32LE(152, seg + 4);
  binary.writeBigUInt64LE(4n, seg + 32);
  binary.writeBigUInt64LE(BigInt(code), seg + 40);
  binary.writeBigUInt64LE(4n, seg + 48);
  binary.writeUInt32LE(1, seg + 64);
  binary.write("__text", section);
  binary.writeBigUInt64LE(4n, section + 40);
  binary.writeUInt32LE(code, section + 48);
  binary.writeUInt32LE(0x80000400, section + 64);
  binary.writeUInt32LE(2, sym);
  binary.writeUInt32LE(24, sym + 4);
  binary.writeUInt32LE(entry, sym + 8);
  binary.writeUInt32LE(1, sym + 12);
  binary.writeUInt32LE(strings, sym + 16);
  binary.writeUInt32LE(symbol.length + 2, sym + 20);
  binary.writeUInt32LE(1, entry);
  binary[entry + 4] = 0x0e;
  binary[entry + 5] = 1;
  binary.write(symbol, strings + 1);
  assert.equal(observeNativeLanguages(binary).objcMethods[0]?.implementationByteOffset, code);
  binary[entry + 4] = 0;
  assert.deepEqual(observeNativeLanguages(binary).objcMethods, []);
  binary[entry + 4] = 0x0e;
  binary.writeUInt32LE(code + 1, section + 48);
  assert.equal(observeNativeLanguages(binary).status, "partial");
});
