import { hasBytes, hex, inventoryLimit, labelLimit, nulLabel, observed, partial, safeNumber, unrecognized, utf8Label } from "./artifact-format.ts";
import { classifyModuleSection, observeLinuxModuleSections } from "./artifact-linux-module.ts";
import { readElfSymbols, type ElfSymbolSection } from "./artifact-elf-symbols.ts";
import { readElfUnwind } from "./artifact-elf-unwind.ts";

const magic = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

export function isElf(bytes: Buffer) {
  return bytes.subarray(0, magic.length).equals(magic);
}

type IndexedTable = { byteOffset: number | null; entryBytes: number; count: number | null; minimumEntryBytes: number };

function tableLimit(length: number, headerBytes: number, table: IndexedTable, limit = inventoryLimit) {
  if (table.count === 0 && table.byteOffset === 0) return { count: 0 };
  const { byteOffset, entryBytes, count, minimumEntryBytes } = table;
  if (byteOffset === null || byteOffset < headerBytes || count === null || count === 0
    || entryBytes < minimumEntryBytes || byteOffset > length) {
    return { count: 0, reason: "Invalid table offset, entry size or count." };
  }
  const available = Math.floor((length - byteOffset) / entryBytes);
  const entries = Math.min(available, count, limit);
  const reason = entries === count ? undefined : available < count ? "Table extends past the file." : "Table entry limit reached.";
  return { count: entries, reason };
}

// ELF gABI, ELF header, section header and program header tables.
// https://gabi.xinuos.com/v42/elf/02-eheader.html
// https://gabi.xinuos.com/v42/elf/03-sheader.html
// https://gabi.xinuos.com/v42/elf/07-pheader.html
export function observeElf(bytes: Buffer, capability: string) {
  if (!isElf(bytes)) return unrecognized("Expected ELF identification bytes.");
  const elfClass = bytes[4];
  const encoding = bytes[5];
  if (bytes.length < 16) return partial("elf", "Truncated ELF identification.");
  if (elfClass !== 1 && elfClass !== 2 || encoding !== 1 && encoding !== 2 || bytes[6] !== 1) {
    return partial("elf", "Unsupported ELF class, byte order or identification version.");
  }
  const wide = elfClass === 2;
  const little = encoding === 1;
  const u16 = (at: number) => little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at);
  const u32 = (at: number) => little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
  const word = (at: number) => wide ? little ? bytes.readBigUInt64LE(at) : bytes.readBigUInt64BE(at) : BigInt(u32(at));
  const headerSize = wide ? 64 : 52;
  if (bytes.length < headerSize) return partial("elf", "Truncated ELF header.");
  const fields = { bits: wide ? 64 : 32, endianness: little ? "little" : "big", machine: u16(18), objectType: u16(16) };
  const sizesOffset = wide ? 52 : 40;
  const declaredHeaderBytes = u16(sizesOffset);
  if (u32(20) !== 1 || declaredHeaderBytes < headerSize || declaredHeaderBytes > bytes.length) {
    return partial("elf", "Invalid ELF header length or version.", fields);
  }

  const moduleMetadata = capability === "inspect-linux-module";
  if (moduleMetadata && fields.objectType !== 1) return unrecognized("Expected a relocatable ELF for Linux module metadata.", fields);
  const sectionEntryBytes = u16(sizesOffset + 6);
  const sectionMinimumBytes = wide ? 64 : 40;
  const sectionOffset = safeNumber(word(wide ? 40 : 32));
  const sectionCount16 = u16(sizesOffset + 8);
  const nameIndex16 = u16(sizesOffset + 10);
  const programCount16 = u16(sizesOffset + 4);
  const sectionZero = sectionOffset !== null && sectionOffset >= declaredHeaderBytes && sectionEntryBytes >= sectionMinimumBytes
    && hasBytes(bytes.length, sectionOffset, sectionEntryBytes) && u32(sectionOffset + 4) === 0 ? sectionOffset : null;
  const sectionCount = sectionCount16 === 0 && sectionOffset !== 0
    ? sectionZero === null ? null : safeNumber(word(sectionZero + (wide ? 32 : 20))) : sectionCount16;
  const nameIndex = nameIndex16 === 0xffff && sectionZero !== null ? u32(sectionZero + (wide ? 40 : 24)) : nameIndex16;
  const programCount = programCount16 === 0xffff ? sectionZero === null ? null : u32(sectionZero + (wide ? 44 : 28)) : programCount16;
  const dependencies = capability === "inspect-elf-dependencies";
  const readSections = capability !== "inspect-binary-hardening" && !dependencies;
  const sectionTable = tableLimit(bytes.length, declaredHeaderBytes, { byteOffset: sectionOffset, entryBytes: sectionEntryBytes,
    count: sectionCount, minimumEntryBytes: sectionMinimumBytes }, moduleMetadata ? 65_536 : inventoryLimit);
  const errors = new Set<string>();
  if (sectionTable.reason && readSections) errors.add(sectionTable.reason);

  const readSection = (index: number) => {
    const offset = Number(sectionOffset) + index * sectionEntryBytes;
    const type = u32(offset + 4);
    const byteOffset = safeNumber(word(offset + (wide ? 24 : 16)));
    const sizeBytes = safeNumber(word(offset + (wide ? 32 : 20)));
    const fileBacked = type !== 0 && type !== 8;
    const validFileRange = fileBacked && byteOffset !== null && sizeBytes !== null && hasBytes(bytes.length, byteOffset, sizeBytes);
    const flags = word(offset + 8);
    return { index, type, flags: safeNumber(flags) ?? hex(flags), address: hex(word(offset + (wide ? 16 : 12))),
      byteOffset, sizeBytes, fileBacked, validFileRange, labelOffset: u32(offset), alignment: safeNumber(word(offset + (wide ? 48 : 32))),
      link: u32(offset + (wide ? 40 : 24)), info: u32(offset + (wide ? 44 : 28)),
      entryBytes: safeNumber(word(offset + (wide ? 56 : 36))) };
  };

  const ranges = [];
  const sections = [];
  const detailedSections: ElfSymbolSection[] = [];
  if (readSections) {
    // Read a single name-table header directly if it lies beyond the inventory limit.
    const nameEntryOffset = Number(sectionOffset) + nameIndex * sectionEntryBytes;
    const nameTable = nameIndex > 0 && sectionOffset !== null && sectionOffset >= declaredHeaderBytes
      && sectionEntryBytes >= sectionMinimumBytes && sectionCount !== null && nameIndex < sectionCount
      && hasBytes(bytes.length, nameEntryOffset, sectionEntryBytes) ? readSection(nameIndex) : null;
    let moduleNames: Buffer | undefined;
    if (moduleMetadata && nameTable?.validFileRange && nameTable.type === 3) {
      const offset = Number(nameTable.byteOffset);
      moduleNames = bytes.subarray(offset, offset + Number(nameTable.sizeBytes));
      if ((BigInt(nameTable.flags) & 0x800n) !== 0n || moduleNames[0] !== 0 || moduleNames.at(-1) !== 0) {
        return partial("linux-module", "Expected an uncompressed, NUL-framed ELF section name table.", { ...fields, section: null, entries: [] });
      }
    }
    if (!nameTable?.validFileRange || nameTable.type !== 3) {
      if (nameIndex !== 0) errors.add("Section name table is unavailable.");
    }
    for (let index = 0; index < sectionTable.count; index++) {
      const { labelOffset, alignment, link, info, entryBytes, ...section } = readSection(index);
      if (index === 0 && section.type !== 0) errors.add("ELF section zero is not a null entry.");
      let name = labelOffset === 0 ? "" : null;
      if (labelOffset !== 0 && nameTable?.validFileRange && nameTable.type === 3) {
        const start = Number(nameTable.byteOffset);
        name = moduleNames ? classifyModuleSection(moduleNames, labelOffset)
          : nulLabel(bytes, start + labelOffset, start + Number(nameTable.sizeBytes));
      }
      if (name === null) errors.add("One or more section names are unavailable.");
      if (section.fileBacked && !section.validFileRange) errors.add("One or more section ranges extend past the file.");
      const named = { ...section, name };
      sections.push(named);
      detailedSections.push({ ...named, link, info, entryBytes });
      if (!moduleMetadata && section.type === 7 && section.validFileRange) {
        ranges.push({ offset: Number(section.byteOffset), size: Number(section.sizeBytes), alignment });
      }
    }
    if (moduleMetadata) {
      const directoryComplete = !sectionTable.reason && nameTable?.validFileRange === true && nameTable.type === 3
        && sections.every((s) => s.name !== null);
      return observeLinuxModuleSections(bytes, fields, sections, directoryComplete, declaredHeaderBytes,
        Number(sectionOffset), sectionTable.count * sectionEntryBytes, errors);
    }
  }

  const segments: ProgramSegment[] = [];
  let incompleteProgramTable = false;
  if (capability === "inspect-elf-notes" || capability === "inspect-binary-hardening" || dependencies) {
    const byteOffset = safeNumber(word(wide ? 32 : 28));
    const entryBytes = u16(sizesOffset + 2);
    const programTable = tableLimit(bytes.length, declaredHeaderBytes,
      { byteOffset, entryBytes, count: programCount, minimumEntryBytes: wide ? 56 : 32 });
    if (programTable.reason) {
      errors.add(programTable.reason);
      incompleteProgramTable = true;
    }
    for (let index = 0; index < programTable.count; index++) {
      const at = Number(byteOffset) + index * entryBytes;
      const type = u32(at);
      const flags = u32(at + (wide ? 4 : 24));
      const offset = safeNumber(word(at + (wide ? 8 : 4)));
      const size = safeNumber(word(at + (wide ? 32 : 16)));
      const alignment = safeNumber(word(at + (wide ? 48 : 28)));
      const validFileRange = offset !== null && size !== null && hasBytes(bytes.length, offset, size);
      if (!validFileRange && type !== 0 && size !== 0) errors.add("One or more segment ranges extend past the file.");
      segments.push({ type, flags, offset, size, validFileRange, address: word(at + (wide ? 16 : 8)) });
      if (type === 4 && validFileRange && offset !== null && size !== null) ranges.push({ offset, size, alignment });
    }
  }

  let metadata: Record<string, unknown>;
  if (capability === "inspect-elf-notes") {
    metadata = { notes: readNotes(bytes, u32, ranges, errors) };
  } else if (dependencies) {
    metadata = readDependencies(bytes, word, wide ? 8 : 4, segments, incompleteProgramTable, errors);
  } else if (capability === "inspect-elf-symbols") {
    metadata = readElfSymbols(bytes, detailedSections, { bits: wide ? 64 : 32, little, u16, u32, word }, errors);
  } else if (capability === "inspect-elf-unwind-ranges") {
    metadata = readElfUnwind(bytes, detailedSections, { little, u32 }, errors);
  } else if (capability === "inspect-binary-hardening") {
    const stack = segments.filter(({ type }) => type === 0x6474e551);
    metadata = { segmentCount: programCount, observedSegments: segments.length,
      hasGnuRelroSegment: segments.some(({ type }) => type === 0x6474e552),
      gnuStackExecutable: stack.length === 1 ? Boolean(stack[0].flags & 1) : null,
      writableExecutableLoadSegments: segments.filter(({ type, flags }) => type === 1 && (flags & 3) === 3).length };
    if (segments.length === 0) errors.add("No program headers available for hardening metadata.");
  } else {
    metadata = { sectionCount, sections };
  }
  const result = { ...fields, ...metadata };
  return errors.size ? partial("elf", [...errors].join(" "), result) : observed("elf", result);
}

type ProgramSegment = { type: number; flags: number; offset: number | null; size: number | null;
  validFileRange: boolean; address: bigint };
type DynamicString = { value: string; byteOffset: number; sizeBytes: number; entryByteOffset: number };
type DynamicEntry = { value: bigint; entryByteOffset: number };
const dynamicTags = { needed: 1n, stringTable: 5n, stringSize: 10n, soname: 14n, rpath: 15n, runpath: 29n };
const singletonTags = new Set([dynamicTags.stringTable, dynamicTags.stringSize, dynamicTags.soname, dynamicTags.rpath, dynamicTags.runpath]);

// ELF gABI dynamic array and file-backed program segments.
// https://gabi.xinuos.com/elf/09-dynamic.html#dynamic-section
function readDependencies(bytes: Buffer, word: (at: number) => bigint, width: number, segments: ProgramSegment[],
  incompleteProgramTable: boolean, errors: Set<string>) {
  const dynamic = segments.filter(({ type }) => type === 2);
  const output = {
    dynamicSegmentPresent: dynamic.length > 0 ? true : incompleteProgramTable ? null : false,
    needed: [] as DynamicString[],
    soname: null as DynamicString | null,
    rpath: null as DynamicString | null,
    runpath: null as DynamicString | null,
  };
  if (dynamic.length === 0 || incompleteProgramTable) return output;
  const [{ offset, size, validFileRange }] = dynamic;
  if (dynamic.length !== 1 || !validFileRange || offset === null || size === null) {
    errors.add("ELF dynamic segment is ambiguous or outside the file.");
    return output;
  }
  const entrySize = width * 2;
  const entries = Math.floor(size / entrySize);
  const singleton = new Map<bigint, DynamicEntry | null>();
  const needed: DynamicEntry[] = [];
  let terminated = false;
  for (let i = 0; i < Math.min(entries, inventoryLimit); i++) {
    const entryByteOffset = offset + i * entrySize;
    const tag = word(entryByteOffset);
    if (tag === 0n) {
      terminated = true;
      break;
    }
    const entry = { value: word(entryByteOffset + width), entryByteOffset };
    if (tag === dynamicTags.needed) needed.push(entry);
    if (singletonTags.has(tag)) {
      if (singleton.has(tag)) {
        errors.add("ELF dynamic array repeats a singleton tag.");
        singleton.set(tag, null);
      } else {
        singleton.set(tag, entry);
      }
    }
  }
  if (!terminated) errors.add(entries > inventoryLimit ? "ELF dynamic entry limit reached." : "ELF dynamic terminator is missing.");
  const address = singleton.get(dynamicTags.stringTable)?.value;
  const length = singleton.get(dynamicTags.stringSize)?.value;
  if (address === undefined || length === undefined || length === 0n || length > BigInt(bytes.length)) {
    errors.add("ELF dynamic string table address or size is unavailable.");
    return output;
  }
  const start = dynamicStringTableOffset(segments, address, length);
  if (start === null) {
    errors.add("ELF dynamic string table is unmapped or ambiguously mapped.");
    return output;
  }
  const end = start + Number(length);
  const readString = (entry: DynamicEntry | null | undefined) => {
    if (!entry) return null;
    if (entry.value < length) {
      const byteOffset = start + Number(entry.value);
      const field = bytes.subarray(byteOffset, Math.min(end, byteOffset + labelLimit + 1));
      const terminator = field.indexOf(0);
      if (terminator >= 0) {
        const value = utf8Label(field.subarray(0, terminator));
        if (value !== null) return { value, byteOffset, sizeBytes: terminator + 1, entryByteOffset: entry.entryByteOffset };
      }
    }
    errors.add("One or more ELF dynamic strings are invalid or exceed their bounds.");
    return null;
  };
  for (const entry of needed) {
    const fact = readString(entry);
    if (fact) output.needed.push(fact);
  }
  output.soname = readString(singleton.get(dynamicTags.soname));
  output.rpath = readString(singleton.get(dynamicTags.rpath));
  output.runpath = readString(singleton.get(dynamicTags.runpath));
  return output;
}

function dynamicStringTableOffset(segments: ProgramSegment[], address: bigint, length: bigint) {
  let mapping: bigint | undefined;
  let complete = false;
  const end = address + length;
  for (const segment of segments) {
    if (segment.type !== 1 || segment.size === 0 || segment.address >= end) continue;
    if (segment.size === null) return null;
    const segmentEnd = segment.address + BigInt(segment.size);
    if (segmentEnd <= address) continue;
    if (!segment.validFileRange || segment.offset === null) return null;
    const delta = BigInt(segment.offset) - segment.address;
    if (mapping !== undefined && mapping !== delta) return null;
    mapping = delta;
    if (segment.address <= address && segmentEnd >= end) complete = true;
  }
  return complete && mapping !== undefined ? Number(address + mapping) : null;
}

type NoteRange = { offset: number; size: number; alignment: number | null };

function readNotes(bytes: Buffer, u32: (at: number) => number, ranges: NoteRange[], errors: Set<string>) {
  const notes = new Map<number, Record<string, unknown>>();
  let scanned = 0;
  for (const range of ranges) {
    const end = range.offset + range.size;
    const alignment = range.alignment === 8 ? 8 : 4;
    const align = (offset: number) => range.offset + Math.ceil((offset - range.offset) / alignment) * alignment;
    for (let at = range.offset; at < end;) {
      if (++scanned > inventoryLimit) {
        errors.add("ELF note entry limit reached.");
        return [...notes.values()];
      }
      if (!hasBytes(end, at, 12)) {
        errors.add("Truncated ELF note header.");
        break;
      }
      const ownerBytes = u32(at);
      const descriptorBytes = u32(at + 4);
      const type = u32(at + 8);
      const descriptor = align(at + 12 + ownerBytes);
      const next = align(descriptor + descriptorBytes);
      if (next > end) {
        errors.add("Truncated ELF note record.");
        break;
      }
      if (!notes.has(at)) {
        const name = bytes.subarray(at + 12, at + 12 + ownerBytes);
        const owner = name.length ? name.at(-1) === 0 ? utf8Label(name.subarray(0, -1)) : null : "";
        if (owner === null) errors.add("One or more ELF note owners could not be decoded.");
        const note: Record<string, unknown> = { byteOffset: at, owner, type, descriptorBytes };
        if (owner === "GNU" && type === 3 && descriptorBytes > 0 && descriptorBytes <= 64) {
          note.gnuBuildId = bytes.subarray(descriptor, descriptor + descriptorBytes).toString("hex");
        }
        notes.set(at, note);
      }
      at = next;
    }
  }
  return [...notes.values()];
}
