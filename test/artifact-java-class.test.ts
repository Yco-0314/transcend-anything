import assert from "node:assert/strict";
import { test } from "node:test";
import { observeJavaClass } from "../src/artifact-java-class.ts";

function u2(...values: number[]) {
  const bytes = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => bytes.writeUInt16BE(value, index * 2));
  return bytes;
}

function utf8(value: string | Buffer) {
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([1]), u2(bytes.length), bytes]);
}

function classEntry(nameIndex: number) {
  return Buffer.concat([Buffer.from([7]), u2(nameIndex)]);
}

function classHeader(pool: Array<Buffer | null>, major = 61, minor = 0) {
  return Buffer.concat([Buffer.from("cafebabe", "hex"), u2(minor, major, pool.length + 1),
    ...pool.filter((entry) => entry !== null)]);
}

function changeU2(bytes: Buffer, offset: number, value: number) {
  const copy = Buffer.from(bytes);
  copy.writeUInt16BE(value, offset);
  return copy;
}

function sample() {
  const header = classHeader([
    classEntry(2), utf8("sample/Tally"), classEntry(4), utf8("java/lang/Object"),
    classEntry(6), utf8("sample/Readable"), classEntry(8), utf8("sample/Writable"),
    Buffer.from("05000000000000000a", "hex"), null,
    utf8("total"), utf8("J"), utf8("ConstantValue"),
    utf8(Buffer.from("eda081edb080", "hex")), utf8("([I)Ljava/lang/String;"),
    utf8("Deprecated"),
  ]);
  const classAndInterfaceTable = u2(0x0421, 1, 3, 2, 5, 7);
  const field = Buffer.concat([u2(0x0019, 11, 12, 1, 13), Buffer.from([0, 0, 0, 2]), u2(9)]);
  const method = u2(0x0401, 14, 15, 0);
  const classAttributes = Buffer.concat([u2(1, 16), Buffer.alloc(4)]);
  const fieldOffset = header.length + classAndInterfaceTable.length + 2;
  const methodOffset = fieldOffset + field.length + 2;
  const bytes = Buffer.concat([header, classAndInterfaceTable, u2(1), field, u2(1), method, classAttributes]);
  return { bytes, header, field, fieldOffset, method, methodOffset };
}

test("Java class metadata resolves ordered interfaces and declared members with original byte ranges", () => {
  const { bytes, field, fieldOffset, method, methodOffset } = sample();
  const result = observeJavaClass(bytes);
  assert.equal(result.format, "java-class");
  assert.equal(result.status, "observed");
  assert.equal(result.className, "sample/Tally");
  assert.equal(result.superClassName, "java/lang/Object");
  assert.deepEqual(result.interfaces, ["sample/Readable", "sample/Writable"]);
  assert.equal(result.majorVersion, 61);
  assert.equal(result.minorVersion, 0);
  assert.equal(result.constantPoolCount, 17);
  assert.equal(result.accessFlags, 0x0421);
  assert.deepEqual(result.fields, [{
    name: "total", descriptor: "J", accessFlags: 0x0019, byteOffset: fieldOffset,
    sizeBytes: field.length, attributeCount: 1,
  }]);
  assert.deepEqual(result.methods, [{
    name: "\u{10400}", descriptor: "([I)Ljava/lang/String;", accessFlags: 0x0401, byteOffset: methodOffset,
    sizeBytes: method.length, attributeCount: 0,
  }]);
});

test("Java class metadata distinguishes an absent superclass and accepts preview and legacy minor versions", () => {
  const pool = [classEntry(2), utf8("java/lang/Object")];
  for (const [major, minor] of [[71, 65535], [45, 3]]) {
    const bytes = Buffer.concat([classHeader(pool, major, minor), u2(0x0021, 1, 0, 0, 0, 0, 0)]);
    const result = observeJavaClass(bytes);
    assert.equal(result.status, "observed");
    assert.equal(result.superClassName, null);
    assert.equal(result.majorVersion, major);
    assert.equal(result.minorVersion, minor);
  }
});

test("Java class metadata rejects non-class inputs and the overlapping Mach-O fat header", () => {
  const fatHeader = Buffer.from("cafebabe0000000201000007", "hex");
  for (const bytes of [Buffer.from("not a class"), fatHeader]) {
    const result = observeJavaClass(bytes);
    assert.equal(result.status, "unrecognized");
    assert.equal(result.format, "unknown");
  }
});

test("Java class metadata reports incomplete declarations and keeps previously framed entries", () => {
  const { bytes, methodOffset } = sample();
  const result = observeJavaClass(bytes.subarray(0, methodOffset + 7));
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /method declaration/i);
  assert.equal(result.className, "sample/Tally");
  assert.equal(Array.isArray(result.fields) && result.fields.length, 1);
  assert.deepEqual(result.methods, []);
});

test("Java class metadata reports invalid reference types, attribute framing, and class versions", () => {
  const { bytes, header, fieldOffset, methodOffset } = sample();
  const cases: Array<[Buffer, RegExp]> = [
    [bytes.subarray(0, 7), /version/i],
    [changeU2(bytes, 4, 1), /version/i],
    [changeU2(bytes, 6, 72), /version/i],
    [changeU2(bytes, 8, 0), /constant pool count/i],
    [Buffer.concat([classHeader([Buffer.from([2])]), u2(0)]), /constant pool tag/i],
    [classHeader([Buffer.from("05000000000000000a", "hex")]), /constant pool slot/i],
    [changeU2(bytes, header.length + 2, 2), /class name/i],
    [changeU2(bytes, header.length + 4, 0), /superclass/i],
    [changeU2(bytes, header.length + 8, 10), /interface name/i],
    [changeU2(bytes, fieldOffset + 8, 1), /attribute name/i],
    [changeU2(bytes, fieldOffset + 10, 0xffff), /attribute payload/i],
    [changeU2(bytes, methodOffset + 4, 12), /method descriptor/i],
    [bytes.subarray(0, -1), /class attribute header/i],
    [Buffer.concat([bytes, Buffer.alloc(1)]), /trailing bytes/i],
  ];
  for (const [fixture, reason] of cases) {
    const result = observeJavaClass(fixture);
    assert.equal(result.status, "partial", String(reason));
    assert.match(String(result.reason), reason);
  }
});

test("Java class labels support modified UTF-8 and refuse standard four-byte and overlong encodings", () => {
  for (const encoded of ["f0909080", "c181", "e08081", "00", "c2"]) {
    const header = classHeader([classEntry(2), utf8(Buffer.from(encoded, "hex"))]);
    const result = observeJavaClass(Buffer.concat([header, u2(0x0021, 1, 0, 0, 0, 0, 0)]));
    assert.equal(result.status, "partial", encoded);
    assert.match(String(result.reason), /modified UTF-8/i);
  }
  const header = classHeader([classEntry(2), utf8(Buffer.alloc(1025, 0x61))]);
  const result = observeJavaClass(Buffer.concat([header, u2(0x0021, 1, 0, 0, 0, 0, 0)]));
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /label byte limit/i);
});

test("Java class metadata bounds the number of reported interface records", () => {
  const { bytes, header } = sample();
  const interfaces = Array.from({ length: 1025 }, (_, i) => i % 2 === 0 ? 5 : 7);
  const packed = Buffer.concat([bytes.subarray(0, header.length + 6), u2(interfaces.length, ...interfaces), u2(0, 0, 0)]);
  const result = observeJavaClass(packed);
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /interface limit/i);
  assert.equal(Array.isArray(result.interfaces) && result.interfaces.length, 1024);
});
