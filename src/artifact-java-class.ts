import { hasBytes, inventoryLimit, labelLimit, observed, partial, unrecognized } from "./artifact-format.ts";

// JVMS 27 Chapter 4, class declarations, descriptors, and attributes.
// https://docs.oracle.com/en/java/javase/27/docs/specs/jvms/jvms-4.html
const format = "java-class";
const magic = 0xcafebabe;
const minimumMajorVersion = 45;
const maximumMajorVersion = 71;
const attributeLimit = 16_384;
const staticFlag = 0x0008;
const moduleFlag = 0x8000;

// Payload sizes and introduction versions for fixed-width constant pool tags other than Class.
const constantLayouts = new Map([
  [3, [4, 45]], [4, [4, 45]], [5, [8, 45]], [6, [8, 45]], [8, [2, 45]],
  [9, [4, 45]], [10, [4, 45]], [11, [4, 45]], [12, [4, 45]],
  [15, [3, 51]], [16, [2, 51]], [17, [4, 55]], [18, [4, 51]], [19, [2, 53]], [20, [2, 53]],
]);

type PoolEntry = { text: Buffer } | { nameIndex: number };
type ConstantPool = Array<PoolEntry | undefined>;
type Member = { name: string; descriptor: string; accessFlags: number;
  byteOffset: number; sizeBytes: number; attributeCount: number };

class JavaClassReadError extends Error {}

class ClassReader {
  bytes: Buffer;
  offset = 0;
  attributesRead = 0;

  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }

  consume(size: number, context: string) {
    const start = this.offset;
    if (!hasBytes(this.bytes.length, start, size)) throw new JavaClassReadError("Truncated Java " + context + ".");
    this.offset += size;
    return start;
  }
}

function readConstantPool(reader: ClassReader, count: number, majorVersion: number): ConstantPool {
  const pool: ConstantPool = new Array(count);
  for (let index = 1; index < count; index++) {
    const tag = reader.bytes[reader.consume(1, "constant pool tag")];
    if (tag === 1) {
      const size = reader.bytes.readUInt16BE(reader.consume(2, "constant pool text length"));
      const start = reader.consume(size, "constant pool text");
      pool[index] = { text: reader.bytes.subarray(start, reader.offset) };
    } else if (tag === 7) {
      pool[index] = { nameIndex: reader.bytes.readUInt16BE(reader.consume(2, "constant pool class reference")) };
    } else {
      const layout = constantLayouts.get(tag);
      if (!layout || layout[1] > majorVersion) throw new JavaClassReadError("Unsupported Java constant pool tag for this version.");
      reader.consume(layout[0], "constant pool entry");
      if (tag === 5 || tag === 6) {
        if (++index >= count) throw new JavaClassReadError("Missing reserved Java constant pool slot after a long or double.");
      }
    }
  }
  return pool;
}

function continuation(byte: number) {
  return (byte & 0xc0) === 0x80;
}

function decodeModifiedUtf8(bytes: Buffer): string | null {
  const units: number[] = [];
  for (let offset = 0; offset < bytes.length;) {
    const first = bytes[offset++];
    if (first > 0 && first < 0x80) {
      units.push(first);
    } else if (first >= 0xc0 && first <= 0xdf && offset < bytes.length) {
      const second = bytes[offset++];
      const unit = ((first & 0x1f) << 6) | (second & 0x3f);
      if (!continuation(second) || (unit !== 0 && unit < 0x80)) return null;
      units.push(unit);
    } else if (first >= 0xe0 && first <= 0xef && offset + 1 < bytes.length) {
      const second = bytes[offset++];
      const third = bytes[offset++];
      const unit = ((first & 0x0f) << 12) | ((second & 0x3f) << 6) | (third & 0x3f);
      if (!continuation(second) || !continuation(third) || unit < 0x800) return null;
      units.push(unit);
    } else {
      return null;
    }
  }
  // Supplementary characters use a pair of encoded UTF-16 code units.
  return String.fromCharCode(...units);
}

function poolText(pool: ConstantPool, index: number) {
  const entry = pool[index];
  return entry && "text" in entry ? entry.text : null;
}

function readLabel(pool: ConstantPool, index: number, context: string) {
  const text = poolText(pool, index);
  if (!text) throw new JavaClassReadError("Invalid Java " + context + " reference.");
  if (text.length > labelLimit) throw new JavaClassReadError("Java " + context + " label byte limit reached.");
  const label = decodeModifiedUtf8(text);
  if (label === null) throw new JavaClassReadError("Invalid modified UTF-8 in Java " + context + ".");
  return label;
}

function validUnqualifiedName(name: string) {
  return name.length > 0 && !/[.;\[\/]/u.test(name);
}

function validInternalName(name: string) {
  return name.split("/").every(validUnqualifiedName);
}

function readClassName(pool: ConstantPool, index: number, context: string) {
  const entry = pool[index];
  if (!entry || !("nameIndex" in entry)) throw new JavaClassReadError("Invalid Java " + context + " reference.");
  const name = readLabel(pool, entry.nameIndex, context);
  if (!validInternalName(name)) throw new JavaClassReadError("Invalid Java " + context + ".");
  return name;
}

function fieldDescriptorEnd(descriptor: string, start: number) {
  let offset = start;
  while (descriptor[offset] === "[") offset++;
  if (offset - start > 255) return -1;
  const type = descriptor[offset];
  if (type && "BCDFIJSZ".includes(type)) return offset + 1;
  if (type !== "L") return -1;
  const end = descriptor.indexOf(";", offset + 1);
  return end >= 0 && validInternalName(descriptor.slice(offset + 1, end)) ? end + 1 : -1;
}

function validMethodDescriptor(descriptor: string, accessFlags: number) {
  if (!descriptor.startsWith("(")) return false;
  let parameterSlots = (accessFlags & staticFlag) === 0 ? 1 : 0;
  let offset = 1;
  while (descriptor[offset] !== ")") {
    const next = fieldDescriptorEnd(descriptor, offset);
    if (next === -1) return false;
    const type = descriptor[offset];
    parameterSlots += type === "J" || type === "D" ? 2 : 1;
    if (parameterSlots > 255) return false;
    offset = next;
  }
  return descriptor[offset + 1] === "V"
    ? offset + 2 === descriptor.length
    : fieldDescriptorEnd(descriptor, offset + 1) === descriptor.length;
}

function readAttributes(reader: ClassReader, pool: ConstantPool, count: number, context: string) {
  for (let index = 0; index < count; index++) {
    if (reader.attributesRead >= attributeLimit) throw new JavaClassReadError("Java attribute header limit reached.");
    const start = reader.consume(6, context + " attribute header");
    const nameIndex = reader.bytes.readUInt16BE(start);
    if (!poolText(pool, nameIndex)) throw new JavaClassReadError("Invalid Java " + context + " attribute name reference.");
    reader.consume(reader.bytes.readUInt32BE(start + 2), context + " attribute payload");
    reader.attributesRead++;
  }
}

function readMembers(reader: ClassReader, pool: ConstantPool, kind: "field" | "method", members: Member[]) {
  const count = reader.bytes.readUInt16BE(reader.consume(2, kind + " count"));
  for (let index = 0; index < count; index++) {
    if (index >= inventoryLimit) throw new JavaClassReadError("Java " + kind + " limit reached.");
    const start = reader.consume(8, kind + " declaration");
    const accessFlags = reader.bytes.readUInt16BE(start);
    const name = readLabel(pool, reader.bytes.readUInt16BE(start + 2), kind + " name");
    const descriptor = readLabel(pool, reader.bytes.readUInt16BE(start + 4), kind + " descriptor");
    const attributeCount = reader.bytes.readUInt16BE(start + 6);
    const specialMethod = kind === "method" && (name === "<init>" || name === "<clinit>");
    if (!validUnqualifiedName(name) || (kind === "method" && /[<>]/u.test(name) && !specialMethod)) {
      throw new JavaClassReadError("Invalid Java " + kind + " name.");
    }
    const validDescriptor = kind === "field" ? fieldDescriptorEnd(descriptor, 0) === descriptor.length
      : validMethodDescriptor(descriptor, accessFlags);
    if (!validDescriptor) throw new JavaClassReadError("Invalid Java " + kind + " descriptor.");
    readAttributes(reader, pool, attributeCount, kind);
    members.push({ name, descriptor, accessFlags, byteOffset: start, sizeBytes: reader.offset - start, attributeCount });
  }
}

export function observeJavaClass(bytes: Buffer) {
  if (bytes.length < 4 || bytes.readUInt32BE(0) !== magic) return unrecognized("Expected Java class file identification bytes.");
  if (bytes.length < 8) return partial(format, "Truncated Java class file version.");
  const minorVersion = bytes.readUInt16BE(4);
  const majorVersion = bytes.readUInt16BE(6);
  // Ordinary Mach-O fat headers share the magic but encode their architecture count here.
  if (majorVersion < minimumMajorVersion) return unrecognized("Expected a Java class file major version of at least 45.");
  const version = { majorVersion, minorVersion };
  if (majorVersion > maximumMajorVersion || (majorVersion >= 56 && minorVersion !== 0 && minorVersion !== 0xffff)) {
    return partial(format, "Unsupported Java class file version.", version);
  }
  if (bytes.length < 10) return partial(format, "Truncated Java constant pool count.", version);
  const constantPoolCount = bytes.readUInt16BE(8);
  if (constantPoolCount === 0) return partial(format, "Invalid Java constant pool count.", { ...version, constantPoolCount });
  const metadata: { majorVersion: number; minorVersion: number; constantPoolCount: number;
    accessFlags?: number; className?: string; superClassName?: string | null;
    interfaces: string[]; fields: Member[]; methods: Member[] } = {
    ...version, constantPoolCount, interfaces: [], fields: [], methods: [],
  };
  const reader = new ClassReader(bytes);
  reader.offset = 10;
  try {
    const pool = readConstantPool(reader, constantPoolCount, majorVersion);
    const start = reader.consume(8, "class declaration");
    const accessFlags = bytes.readUInt16BE(start);
    metadata.accessFlags = accessFlags;
    const className = readClassName(pool, bytes.readUInt16BE(start + 2), "class name");
    metadata.className = className;
    const superIndex = bytes.readUInt16BE(start + 4);
    const noSuperclass = className === "java/lang/Object" || (accessFlags & moduleFlag) !== 0;
    if ((superIndex === 0) !== noSuperclass) throw new JavaClassReadError("Invalid Java superclass index.");
    metadata.superClassName = superIndex === 0 ? null : readClassName(pool, superIndex, "superclass name");
    const interfaceCount = bytes.readUInt16BE(start + 6);
    for (let index = 0; index < interfaceCount; index++) {
      if (index >= inventoryLimit) throw new JavaClassReadError("Java interface limit reached.");
      const interfaceIndex = bytes.readUInt16BE(reader.consume(2, "interface index"));
      metadata.interfaces.push(readClassName(pool, interfaceIndex, "interface name"));
    }
    readMembers(reader, pool, "field", metadata.fields);
    readMembers(reader, pool, "method", metadata.methods);
    const attributeCount = bytes.readUInt16BE(reader.consume(2, "class attribute count"));
    readAttributes(reader, pool, attributeCount, "class");
    if (reader.offset !== bytes.length) throw new JavaClassReadError("Unexpected trailing bytes after the Java class file.");
  } catch (error) {
    if (!(error instanceof JavaClassReadError)) throw error;
    return partial(format, error.message, metadata);
  }
  return observed(format, metadata);
}
