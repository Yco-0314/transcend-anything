import { hasBytes, inventoryLimit, nulLabel, observed, partial, safeNumber, unrecognized } from "./artifact-format.ts";

// Apple Mach-O format declarations in mach-o/loader.h and mach-o/fat.h.
// https://github.com/apple-oss-distributions/xnu/tree/main/EXTERNAL_HEADERS/mach-o
const magic = {
  thin32: 0xfeedface, thin32Little: 0xcefaedfe,
  thin64: 0xfeedfacf, thin64Little: 0xcffaedfe,
  fat32: 0xcafebabe, fat64: 0xcafebabf, fat32Swapped: 0xbebafeca, fat64Swapped: 0xbfbafeca,
};
const architectureLimit = 32;
const dylibUseMarker = 0x1a741800;
const dylibIdentity = 0x0d;
const dependencies = new Set([0x0c, 0x80000018, 0x8000001f, 0x20, 0x80000023]);
const runpath = 0x8000001c;
const uuidCommand = 0x1b;

const commandNames = ["unknown", "LC_SEGMENT", "LC_SYMTAB", "LC_SYMSEG", "LC_THREAD", "LC_UNIXTHREAD",
  "LC_LOADFVMLIB", "LC_IDFVMLIB", "LC_IDENT", "LC_FVMFILE", "LC_PREPAGE", "LC_DYSYMTAB", "LC_LOAD_DYLIB",
  "LC_ID_DYLIB", "LC_LOAD_DYLINKER", "LC_ID_DYLINKER", "LC_PREBOUND_DYLIB", "LC_ROUTINES", "LC_SUB_FRAMEWORK",
  "LC_SUB_UMBRELLA", "LC_SUB_CLIENT", "LC_SUB_LIBRARY", "LC_TWOLEVEL_HINTS", "LC_PREBIND_CKSUM", "LC_LOAD_WEAK_DYLIB",
  "LC_SEGMENT_64", "LC_ROUTINES_64", "LC_UUID", "LC_RPATH", "LC_CODE_SIGNATURE", "LC_SEGMENT_SPLIT_INFO",
  "LC_REEXPORT_DYLIB", "LC_LAZY_LOAD_DYLIB", "LC_ENCRYPTION_INFO", "LC_DYLD_INFO", "LC_LOAD_UPWARD_DYLIB",
  "LC_VERSION_MIN_MACOSX", "LC_VERSION_MIN_IPHONEOS", "LC_FUNCTION_STARTS", "LC_DYLD_ENVIRONMENT", "LC_MAIN",
  "LC_DATA_IN_CODE", "LC_SOURCE_VERSION", "LC_DYLIB_CODE_SIGN_DRS", "LC_ENCRYPTION_INFO_64", "LC_LINKER_OPTION",
  "LC_LINKER_OPTIMIZATION_HINT", "LC_VERSION_MIN_TVOS", "LC_VERSION_MIN_WATCHOS", "LC_NOTE", "LC_BUILD_VERSION",
  "LC_DYLD_EXPORTS_TRIE", "LC_DYLD_CHAINED_FIXUPS", "LC_FILESET_ENTRY", "LC_ATOM_INFO", "LC_FUNCTION_VARIANTS",
  "LC_FUNCTION_VARIANT_FIXUPS", "LC_TARGET_TRIPLE", "LC_LAZY_LOAD_DYLIB_INFO"];
const requiredCommandIds = new Set([0x18, 0x1c, 0x1f, 0x23, 0x28, 0x33, 0x34, 0x35]);

type ByteRange = { byteOffset: number; sizeBytes: number };
type Command = ByteRange & { value: number; kind: string };
type Dylib = Command & { name: string; nameByteOffset: number; timestamp: number | null;
  currentVersion: string | null; compatibilityVersion: string | null; useFlags?: number };
type Runpath = ByteRange & { path: string; pathByteOffset: number };
type FatArchitecture = { entryByteOffset: number; cpuType: number; cpuSubtype: number;
  byteOffset: number | null; sizeBytes: number | null; alignmentPower: number };

function thinLayout(value: number) {
  switch (value) {
    case magic.thin32: return { wordSize: 32, byteOrder: "big" } as const;
    case magic.thin32Little: return { wordSize: 32, byteOrder: "little" } as const;
    case magic.thin64: return { wordSize: 64, byteOrder: "big" } as const;
    case magic.thin64Little: return { wordSize: 64, byteOrder: "little" } as const;
    default: return null;
  }
}

function fatWidth(value: number) {
  if (value === magic.fat32 || value === magic.fat32Swapped) return 32;
  if (value === magic.fat64 || value === magic.fat64Swapped) return 64;
  return null;
}

export function isMachO(bytes: Buffer) {
  if (bytes.length < 4) return false;
  const value = bytes.readUInt32BE(0);
  return thinLayout(value) !== null || fatWidth(value) !== null;
}

function commandName(value: number) {
  if (value === 0x80000022) return "LC_DYLD_INFO_ONLY";
  const id = value & 0x7fff_ffff;
  if (requiredCommandIds.has(id) !== (value >= 0x8000_0000)) return "unknown";
  return commandNames[id] ?? "unknown";
}

function dylibVersion(value: number) {
  return value === 0xffff_ffff ? null : `${value >>> 16}.${(value >>> 8) & 255}.${value & 255}`;
}

function commandString(bytes: Buffer, command: Command, relativeOffset: number, minimumOffset: number) {
  if (relativeOffset < minimumOffset || relativeOffset >= command.sizeBytes) return null;
  const offset = command.byteOffset + relativeOffset;
  const text = nulLabel(bytes, offset, command.byteOffset + command.sizeBytes);
  return text ? { text, offset } : null;
}

function readDylib(bytes: Buffer, command: Command, u32: (offset: number) => number): Dylib | null {
  if (command.sizeBytes < 24) return null;
  const start = command.byteOffset;
  const relativeOffset = u32(start + 8);
  const timestamp = u32(start + 12);
  const alternate = relativeOffset === 28 && timestamp === dylibUseMarker && (command.value === 0x0c || command.value === 0x80000018);
  const label = commandString(bytes, command, relativeOffset, alternate ? 28 : 24);
  if (!label) return null;
  const dylib: Dylib = { ...command, name: label.text, nameByteOffset: label.offset, timestamp: alternate ? null : timestamp,
    currentVersion: dylibVersion(u32(start + 16)), compatibilityVersion: dylibVersion(u32(start + 20)) };
  if (alternate) dylib.useFlags = u32(start + 24);
  return dylib;
}

function sliceResult(fields: Record<string, unknown>, reasons: Set<string> | string) {
  const reason = typeof reasons === "string" ? reasons : [...reasons].join(" ");
  return reason ? { ...fields, status: "partial", reason } : { ...fields, status: "observed", reason: null };
}

function observeSlice(bytes: Buffer, range: ByteRange, budget: { commandsLeft: number }, architecture?: FatArchitecture) {
  const { byteOffset: start, sizeBytes } = range;
  const end = start + sizeBytes;
  const base = architecture ? { ...range, architecture } : range;
  if (sizeBytes < 4) return sliceResult(base, "Truncated Mach-O slice magic.");
  const layout = thinLayout(bytes.readUInt32BE(start));
  if (!layout) return sliceResult(base, "Expected a thin Mach-O header in the slice.");
  const headerSize = layout.wordSize === 64 ? 32 : 28;
  if (sizeBytes < headerSize) return sliceResult({ ...base, ...layout }, "Truncated Mach-O header.");
  const u32 = layout.byteOrder === "little" ? (offset: number) => bytes.readUInt32LE(offset) : (offset: number) => bytes.readUInt32BE(offset);
  const header = { ...base, ...layout, cpuType: u32(start + 4), cpuSubtype: u32(start + 8), fileType: u32(start + 12),
    commandCount: u32(start + 16), commandBytes: u32(start + 20), flags: u32(start + 24) };
  if (architecture && (architecture.cpuType !== header.cpuType || (architecture.cpuSubtype & 0x00ff_ffff) !== (header.cpuSubtype & 0x00ff_ffff))) {
    return sliceResult(header, "Mach-O slice CPU identity differs from the universal table.");
  }
  const fields = { ...header, commands: [] as Command[], dylibId: null as Dylib | null, dylibs: [] as Dylib[],
    rpaths: [] as Runpath[], uuid: null as string | null };
  const commandStart = start + headerSize;
  if (!hasBytes(end, commandStart, header.commandBytes)) return sliceResult(fields, "Truncated Mach-O load-command region.");
  const commandEnd = commandStart + header.commandBytes;
  const alignment = layout.wordSize / 8;
  const reasons = new Set<string>();
  let offset = commandStart;
  for (let i = 0; i < header.commandCount; i++) {
    if (budget.commandsLeft === 0) return sliceResult(fields, reasons.add("Mach-O command limit reached."));
    if (!hasBytes(commandEnd, offset, 8)) return sliceResult(fields, reasons.add("Truncated Mach-O load-command header."));
    const value = u32(offset);
    const size = u32(offset + 4);
    if (size < 8 || size % alignment !== 0 || !hasBytes(commandEnd, offset, size)) {
      return sliceResult(fields, reasons.add("Invalid or truncated Mach-O load-command size."));
    }
    const command: Command = { kind: commandName(value), value, byteOffset: offset, sizeBytes: size };
    fields.commands.push(command);
    budget.commandsLeft--;
    if (value === dylibIdentity || dependencies.has(value)) {
      const dylib = readDylib(bytes, command, u32);
      if (!dylib) reasons.add(`Invalid or oversized Mach-O ${command.kind} name or command.`);
      else if (value !== dylibIdentity) fields.dylibs.push(dylib);
      else if (fields.dylibId !== null) reasons.add("Duplicate Mach-O LC_ID_DYLIB command.");
      else fields.dylibId = dylib;
    } else if (value === runpath) {
      const label = size < 12 ? null : commandString(bytes, command, u32(offset + 8), 12);
      if (label) fields.rpaths.push({ path: label.text, pathByteOffset: label.offset, byteOffset: offset, sizeBytes: size });
      else reasons.add("Invalid or oversized Mach-O LC_RPATH path or command.");
    } else if (value === uuidCommand) {
      if (size !== 24) reasons.add("Invalid Mach-O LC_UUID command size.");
      else if (fields.uuid !== null) reasons.add("Duplicate Mach-O LC_UUID command.");
      else {
        const raw = bytes.subarray(offset + 8, offset + 24).toString("hex");
        fields.uuid = [raw.slice(0, 8), raw.slice(8, 12), raw.slice(12, 16), raw.slice(16, 20), raw.slice(20)].join("-");
      }
    }
    offset += size;
  }
  if (offset !== commandEnd) reasons.add("Mach-O load commands do not use their declared region.");
  return sliceResult(fields, reasons);
}

function readArchitecture(bytes: Buffer, entryByteOffset: number, width: number): FatArchitecture {
  const cpuType = bytes.readUInt32BE(entryByteOffset);
  const cpuSubtype = bytes.readUInt32BE(entryByteOffset + 4);
  if (width === 32) return { entryByteOffset, cpuType, cpuSubtype, byteOffset: bytes.readUInt32BE(entryByteOffset + 8),
    sizeBytes: bytes.readUInt32BE(entryByteOffset + 12), alignmentPower: bytes.readUInt32BE(entryByteOffset + 16) };
  return { entryByteOffset, cpuType, cpuSubtype, byteOffset: safeNumber(bytes.readBigUInt64BE(entryByteOffset + 8)),
    sizeBytes: safeNumber(bytes.readBigUInt64BE(entryByteOffset + 16)), alignmentPower: bytes.readUInt32BE(entryByteOffset + 24) };
}

function validRange(bytes: Buffer, architecture: FatArchitecture, tableEnd: number): ByteRange | null {
  const { byteOffset, sizeBytes, alignmentPower } = architecture;
  return byteOffset !== null && sizeBytes !== null && byteOffset >= tableEnd && sizeBytes > 0 && alignmentPower <= 52 &&
    byteOffset % 2 ** alignmentPower === 0 && hasBytes(bytes.length, byteOffset, sizeBytes) ? { byteOffset, sizeBytes } : null;
}

function observeUniversal(bytes: Buffer, value: number, width: number, budget: { commandsLeft: number }) {
  const base = { container: "universal", containerWordSize: width, containerByteOrder: "big" };
  if (value === magic.fat32Swapped || value === magic.fat64Swapped) {
    return partial("macho", "Mach-O universal tables use big-endian byte order.", { ...base, slices: [] });
  }
  if (bytes.length < 8) return partial("macho", "Truncated Mach-O universal header.", { ...base, slices: [] });
  const architectureCount = bytes.readUInt32BE(4);
  const fields = { ...base, architectureCount, slices: [] as ReturnType<typeof sliceResult>[] };
  const stride = width === 32 ? 20 : 32;
  const tableEnd = 8 + architectureCount * stride;
  if (architectureCount === 0) return partial("macho", "Mach-O universal table has no architecture entries.", fields);
  if (architectureCount > architectureLimit) return partial("macho", "Mach-O universal architecture limit reached.", fields);
  if (tableEnd > bytes.length) return partial("macho", "Truncated Mach-O universal architecture table.", fields);
  const architectures = Array.from({ length: architectureCount }, (_, i) => readArchitecture(bytes, 8 + i * stride, width));
  const ranges = architectures.map((architecture) => validRange(bytes, architecture, tableEnd));
  for (const [index, architecture] of architectures.entries()) {
    const range = ranges[index];
    if (!range) fields.slices.push(sliceResult({ architecture }, "Invalid or truncated Mach-O universal slice range or alignment."));
    else if (ranges.some((other, otherIndex) => otherIndex !== index && other !== null &&
      range.byteOffset < other.byteOffset + other.sizeBytes && other.byteOffset < range.byteOffset + range.sizeBytes)) {
      fields.slices.push(sliceResult({ ...range, architecture }, "Mach-O universal slice ranges overlap."));
    } else {
      fields.slices.push(observeSlice(bytes, range, budget, architecture));
    }
  }
  const reasons = [...new Set(fields.slices.flatMap((slice) => slice.reason ? [slice.reason] : []))];
  return reasons.length ? partial("macho", reasons.join(" "), fields) : observed("macho", fields);
}

export function observeMachO(bytes: Buffer) {
  if (!isMachO(bytes)) return unrecognized("Expected a Mach-O or universal identification header.");
  const value = bytes.readUInt32BE(0);
  const budget = { commandsLeft: inventoryLimit };
  const width = fatWidth(value);
  if (width !== null) return observeUniversal(bytes, value, width, budget);
  const slice = observeSlice(bytes, { byteOffset: 0, sizeBytes: bytes.length }, budget);
  const fields = { container: "thin", slices: [slice] };
  return slice.reason ? partial("macho", slice.reason, fields) : observed("macho", fields);
}
