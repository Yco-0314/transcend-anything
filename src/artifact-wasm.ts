import { hasBytes, inventoryLimit, observed, partial, unrecognized, utf8Label } from "./artifact-format.ts";

const wasmMagic = Buffer.from([0, 0x61, 0x73, 0x6d]);
const wasmSectionNames = ["custom", "type", "import", "function", "table", "memory", "global", "export", "start",
  "element", "code", "data", "data-count", "tag"];
const externalKinds = ["function", "table", "memory", "global", "tag"] as const;
type ExternalKind = typeof externalKinds[number];

type Section = { id: number; kind: string; byteOffset: number; sizeBytes: number; name?: string | null };
type ExportRecord = { name: string; kind: ExternalKind; index: number; byteOffset: number; sizeBytes: number };
type ImportRecord = ExportRecord & { module: string; typeIndex?: number };

export function isWasm(bytes: Buffer) {
  return bytes.subarray(0, 4).equals(wasmMagic);
}

function unsignedEnd(bytes: Buffer, start: number, end: number, bits: 32 | 64) {
  const groups = Math.ceil(bits / 7);
  for (let i = 0; i < groups && start + i < end; i++) {
    const byte = bytes[start + i];
    if (i === groups - 1 && byte >= 2 ** (bits - 7 * i)) return null;
    if (byte < 128) return start + i + 1;
  }
  return null;
}

function wasmUnsigned(bytes: Buffer, start: number, end: number) {
  const next = unsignedEnd(bytes, start, end, 32);
  if (next === null) return null;
  let value = 0;
  for (let i = start; i < next; i++) value += (bytes[i] & 127) * 2 ** (7 * (i - start));
  return { value, end: next };
}

function wasmName(bytes: Buffer, start: number, end: number) {
  const length = wasmUnsigned(bytes, start, end);
  if (!length || !hasBytes(end, length.end, length.value)) return null;
  const next = length.end + length.value;
  const value = utf8Label(bytes.subarray(length.end, next));
  return value === null ? null : { value, end: next };
}

function isAbstractHeapType(byte: number) {
  return byte >= 0x69 && byte <= 0x74;
}

function referenceTypeEnd(bytes: Buffer, start: number, end: number) {
  if (start >= end) return null;
  const byte = bytes[start];
  if (isAbstractHeapType(byte)) return start + 1;
  if ((byte !== 0x63 && byte !== 0x64) || start + 1 >= end) return null;
  if (isAbstractHeapType(bytes[start + 1])) return start + 2;
  // An explicit heap type index is a nonnegative s33, encoded separately from abstract heap types.
  const next = unsignedEnd(bytes, start + 1, end, 32);
  return next !== null && (bytes[next - 1] & 0x40) === 0 ? next : null;
}

function importedType(bytes: Buffer, start: number, end: number, kind: ExternalKind):
  { end: number; typeIndex?: number } | { reason: string } {
  if (kind === "function" || kind === "tag") {
    if (kind === "tag") {
      if (start >= end || bytes[start] !== 0) return { reason: "Invalid or unsupported Wasm tag attribute." };
      start++;
    }
    const index = wasmUnsigned(bytes, start, end);
    return index ? { end: index.end, typeIndex: index.value } : { reason: "Invalid or truncated Wasm type index." };
  }

  if (kind === "global") {
    const scalar = start < end && bytes[start] >= 0x7b && bytes[start] <= 0x7f;
    const next = scalar ? start + 1 : referenceTypeEnd(bytes, start, end);
    if (next === null || next >= end || bytes[next] > 1) return { reason: "Invalid or unsupported Wasm global type." };
    return { end: next + 1 };
  }

  const limit = kind === "table" ? referenceTypeEnd(bytes, start, end) : start;
  if (limit === null) return { reason: "Invalid or unsupported Wasm table reference type." };
  if (limit >= end) return { reason: "Truncated Wasm limits." };
  const flag = bytes[limit];
  if (flag !== 0 && flag !== 1 && flag !== 4 && flag !== 5) return { reason: "Unsupported Wasm limits flags." };
  // Core 3 encodes both address types' limits as u64. Semantic validation is separate.
  const minimumEnd = unsignedEnd(bytes, limit + 1, end, 64);
  const next = minimumEnd === null || (flag & 1) === 0 ? minimumEnd : unsignedEnd(bytes, minimumEnd, end, 64);
  return next !== null ? { end: next } : { reason: "Invalid, truncated or unsupported Wasm limits." };
}

function readInterfaceSection(bytes: Buffer, section: Section, imports: ImportRecord[], exports: ExportRecord[]) {
  const end = section.byteOffset + section.sizeBytes;
  const isImport = section.id === 2;
  const label = isImport ? "import" : "export";
  const count = wasmUnsigned(bytes, section.byteOffset, end);
  if (!count) return `Invalid or truncated Wasm ${label} count.`;
  const counts = { function: 0, table: 0, memory: 0, global: 0, tag: 0 };
  const names = new Set<string>();
  let next = count.end;
  for (let index = 0; index < Math.min(count.value, inventoryLimit); index++) {
    const start = next;
    const first = wasmName(bytes, next, end);
    const name = isImport && first ? wasmName(bytes, first.end, end) : first;
    if (!first || !name) return `Invalid, truncated or oversized Wasm ${label} name.`;
    if (name.end >= end) return `Truncated Wasm ${label} kind.`;
    const kind = externalKinds[bytes[name.end]];
    if (!kind) return `Unsupported Wasm ${label} kind.`;
    const typeStart = name.end + 1;
    if (isImport) {
      const type = importedType(bytes, typeStart, end, kind);
      if ("reason" in type) return type.reason;
      next = type.end;
      const entry: ImportRecord = { module: first.value, name: name.value, kind, index: counts[kind]++,
        byteOffset: start, sizeBytes: next - start };
      if (type.typeIndex !== undefined) entry.typeIndex = type.typeIndex;
      imports.push(entry);
    } else {
      const target = wasmUnsigned(bytes, typeStart, end);
      if (!target) return "Invalid or truncated Wasm export index.";
      if (names.has(name.value)) return "Duplicate Wasm export name.";
      names.add(name.value);
      next = target.end;
      exports.push({ name: name.value, kind, index: target.value, byteOffset: start, sizeBytes: next - start });
    }
  }
  if (count.value > inventoryLimit) return `Wasm ${label} entry limit reached.`;
  return next === end ? null : `Unexpected trailing bytes in Wasm ${label} section.`;
}

// WebAssembly Core binary module sections, values and types.
// https://webassembly.github.io/spec/core/binary/modules.html
// https://webassembly.github.io/spec/core/binary/types.html
// https://webassembly.github.io/spec/core/binary/values.html
function observe(bytes: Buffer, includeInterface: boolean) {
  if (!isWasm(bytes)) return unrecognized("Expected Wasm identification bytes.");
  if (bytes.length < 8) return partial("wasm", "Truncated Wasm version.");
  const version = bytes.readUInt32LE(4);
  if (version !== 1) return partial("wasm", "Unsupported Wasm core module version.", { version });
  const sections: Section[] = [];
  const imports: ImportRecord[] = [];
  const exports: ExportRecord[] = [];
  const fields = includeInterface ? { version, sections, imports, exports } : { version, sections };
  const reasons = new Set<string>();
  const scannedSections = new Set<number>();
  for (let offset = 8; offset < bytes.length;) {
    if (sections.length === inventoryLimit) return partial("wasm", "Wasm section limit reached.", fields);
    const id = bytes[offset];
    const length = wasmUnsigned(bytes, offset + 1, bytes.length);
    if (!length || !hasBytes(bytes.length, length.end, length.value)) {
      return partial("wasm", "Invalid or truncated Wasm section length.", fields);
    }
    const end = length.end + length.value;
    const kind = wasmSectionNames[id] ?? "unknown";
    if (kind === "unknown") reasons.add("Unknown Wasm section ID.");
    const section: Section = { id, kind, byteOffset: length.end, sizeBytes: length.value };
    if (id === 0) {
      section.name = wasmName(bytes, length.end, end)?.value ?? null;
      if (section.name === null) reasons.add("Invalid or oversized Wasm custom section name.");
    }
    if (includeInterface && (id === 2 || id === 7)) {
      if (scannedSections.has(id)) {
        reasons.add(`Duplicate Wasm ${kind} section.`);
      } else {
        if (id === 2 && scannedSections.has(7)) reasons.add("Wasm import section follows the export section.");
        scannedSections.add(id);
        const reason = readInterfaceSection(bytes, section, imports, exports);
        if (reason !== null) reasons.add(reason);
      }
    }
    sections.push(section);
    offset = end;
  }
  return reasons.size ? partial("wasm", [...reasons].join(" "), fields) : observed("wasm", fields);
}

export function observeWasm(bytes: Buffer) {
  return observe(bytes, false);
}

export function observeWasmInterface(bytes: Buffer) {
  return observe(bytes, true);
}
