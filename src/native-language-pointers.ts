// On-disk, unauthenticated rebases in dyld's public fixup-chains.h.
// https://github.com/apple-oss-distributions/dyld/blob/main/include/mach-o/fixup-chains.h
import { hasBytes, safeNumber } from "./artifact-format.ts";

export type NativeCommand = { value: number; byteOffset: number; sizeBytes: number };
export type NativeSection = { segment: string; name: string; offset: number; address: number; size: number; flags: number; backed: boolean };

function need(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function u64(bytes: Buffer, at: number) {
  const n = safeNumber(bytes.readBigUInt64LE(at));
  need(n !== null, "Image pointer exceeds supported precision.");
  return n;
}

type Segment = { name: string; address: number; fileOffset: number; fileSize: number };
const slotLimit = 131072;

function inLinkedit(segments: Segment[], at: number, size: number) {
  return segments.some((s) => s.name === "__LINKEDIT" && hasBytes(s.fileSize, at - s.fileOffset, size));
}

// Classic dyld_info_command rebase opcodes describe which words move with the image.
// A word that merely resembles an address is insufficient on a slideable image.
function classicReader(bytes: Buffer, info: NativeCommand, segments: Segment[]) {
  need(info.sizeBytes === 48, "Invalid classic dyld info command.");
  const stream = bytes.readUInt32LE(info.byteOffset + 8);
  const size = bytes.readUInt32LE(info.byteOffset + 12);
  need(size > 0 && size <= 1_048_576 && inLinkedit(segments, stream, size), "Invalid classic dyld rebase stream.");
  const end = stream + size;
  let cursor = stream;
  function uleb() {
    let n = 0;
    for (let shift = 0; shift <= 49 && cursor < end; shift += 7) {
      const digit = bytes[cursor++];
      n += (digit & 127) * 2 ** shift;
      need(Number.isSafeInteger(n), "Oversized classic rebase integer.");
      if (digit < 128) return n;
    }
    throw new Error("Unterminated classic rebase integer.");
  }
  let segment: Segment | undefined;
  let position = 0;
  let pointerType = false;
  let done = false;
  const slots = new Set<number>();
  function add(count: number, skip = 0) {
    need(pointerType && segment && count <= slotLimit - slots.size, "Invalid or oversized classic rebase sequence.");
    for (let i = 0; i < count; i++) {
      const at = segment.fileOffset + position;
      need(hasBytes(segment.fileSize, position, 8) && !slots.has(at), "Invalid or repeated classic rebase slot.");
      slots.add(at);
      position += 8 + skip;
    }
  }
  while (cursor < end && !done) {
    const op = bytes[cursor++];
    const imm = op & 15;
    switch (op >> 4) {
      case 0: need(imm === 0, "Invalid classic rebase terminator."); done = true; break;
      case 1: need(imm === 1, "Unsupported classic rebase type."); pointerType = true; break;
      case 2: segment = segments[imm]; position = uleb(); need(segment, "Invalid classic rebase segment."); break;
      case 3: position += uleb(); break;
      case 4: position += imm * 8; break;
      case 5: add(imm); break;
      case 6: add(uleb()); break;
      case 7: add(1, uleb()); break;
      case 8: { const n = uleb(); add(n, uleb()); break; }
      default: throw new Error("Unsupported classic rebase opcode.");
    }
  }
  // A complete opcode may end exactly at the declared limit. After DONE only padding remains.
  need(!bytes.subarray(cursor, end).some((b) => b !== 0), "Ambiguous classic rebase stream after terminator.");
  return (at: number) => {
    if (bytes.readBigUInt64LE(at) === 0n && !slots.has(at)) return 0;
    need(slots.has(at), "Objective-C pointer slot is absent from classic rebases.");
    return u64(bytes, at);
  };
}

export function imagePointerReader(bytes: Buffer, commands: NativeCommand[]) {
  const segments = commands.filter((c) => c.value === 0x19).map((c) => ({
    name: bytes.toString("latin1", c.byteOffset + 8, c.byteOffset + 24).split("\0", 1)[0],
    address: u64(bytes, c.byteOffset + 24), fileOffset: u64(bytes, c.byteOffset + 40), fileSize: u64(bytes, c.byteOffset + 48),
  }));
  const fixups = commands.filter((c) => c.value === 0x80000034);
  const info = commands.filter((c) => c.value === 0x22 || c.value === 0x80000022);
  if (!fixups.length) {
    if (info.length === 1) return classicReader(bytes, info[0], segments);
    need(!info.length && bytes.readUInt32LE(12) === 2 && !(bytes.readUInt32LE(24) & 0x200000), "No supported fixup inventory for this linked image.");
    return (offset: number) => u64(bytes, offset); // fixed-address executable
  }
  const command = fixups[0];
  need(!info.length && fixups.length === 1 && command.sizeBytes === 16, "Invalid or conflicting chained fixup commands.");
  const base = bytes.readUInt32LE(command.byteOffset + 8);
  const size = bytes.readUInt32LE(command.byteOffset + 12);
  const end = base + size;
  need(size >= 28 && inLinkedit(segments, base, size) && bytes.readUInt32LE(base) === 0, "Invalid chained fixup header.");
  const start = base + bytes.readUInt32LE(base + 4);
  need(start >= base + 28 && hasBytes(end, start, 4), "Invalid chained fixup starts table.");
  const image = segments.find((s) => s.fileOffset === 0 && s.fileSize > 0);
  need(image, "Missing preferred image base for fixups.");
  const count = bytes.readUInt32LE(start);
  need(count <= segments.length && hasBytes(end, start + 4, count * 4), "Invalid chained fixup segment count.");
  const locations = new Map<number, number | null>();
  for (let i = 0; i < count; i++) {
    const rel = bytes.readUInt32LE(start + 4 + 4 * i);
    if (!rel) continue;
    const table = start + rel;
    need(rel >= 4 + 4 * count && hasBytes(end, table, 22), "Truncated chained fixup page table.");
    const pageSize = bytes.readUInt16LE(table + 4);
    const format = bytes.readUInt16LE(table + 6);
    const pages = bytes.readUInt16LE(table + 20);
    const tableSize = bytes.readUInt32LE(table);
    const seg = segments[i];
    need((format === 2 || format === 6) && (pageSize === 4096 || pageSize === 16384), "Unsupported chained pointer encoding.");
    need(tableSize >= 22 + pages * 2 && hasBytes(end, table, tableSize) && u64(bytes, table + 8) === seg.address - image.address &&
      hasBytes(bytes.length, seg.fileOffset, seg.fileSize), "Invalid chained fixup segment range.");
    for (let j = 0; j < pages; j++) {
      let position = bytes.readUInt16LE(table + 22 + j * 2);
      if (position === 0xffff) continue;
      need(!(position & 0x8000), "Unsupported multi-start chained fixup page.");
      for (;;) {
        const withinSegment = j * pageSize + position;
        const at = seg.fileOffset + withinSegment;
        need(!(position & 3) && hasBytes(pageSize, position, 8) && hasBytes(seg.fileSize, withinSegment, 8) &&
          locations.size < slotLimit && !locations.has(at), "Invalid or oversized chained fixup walk.");
        const raw = bytes.readBigUInt64LE(at);
        let target: number | null = null;
        if (!(raw >> 63n)) {
          const low = raw & 0xfffffffffn;
          const high = (raw >> 36n) & 0xffn;
          need(((raw >> 44n) & 0x7fn) === 0n, "Reserved chained rebase bits are set.");
          target = safeNumber((low + (format === 6 ? BigInt(image.address) : 0n)) | (high << 56n));
        }
        locations.set(at, target);
        const delta = Number((raw >> 51n) & 0xfffn) * 4;
        if (!delta) break;
        need(delta >= 8, "Overlapping chained pointer slots.");
        position += delta;
      }
    }
  }
  return (offset: number) => {
    const target = locations.get(offset);
    if (target === undefined && bytes.readBigUInt64LE(offset) === 0n) return 0;
    need(typeof target === "number", "Objective-C pointer has an unresolved bind or missing rebase.");
    return target;
  };
}
