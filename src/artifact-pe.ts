import { hasBytes, hex, inventoryLimit, labelLimit, observed, partial, unrecognized, utf8Label } from "./artifact-format.ts";

const peSignature = Buffer.from([0x50, 0x45, 0, 0]);

export function isDosImage(bytes: Buffer) {
  return bytes[0] === 0x4d && bytes[1] === 0x5a;
}

// Microsoft PE/COFF and ECMA-335 Partition II, CLI image headers.
// https://learn.microsoft.com/en-us/windows/win32/debug/pe-format
// https://www.ecma-international.org/wp-content/uploads/ECMA-335_5th_edition_december_2010.pdf
export function observePe(bytes: Buffer, capability: string) {
  if (!isDosImage(bytes)) return unrecognized("Expected an MZ/PE image.");
  if (bytes.length < 64) return partial("pe", "Truncated DOS stub header.");
  const peOffset = bytes.readUInt32LE(60);
  if (peOffset < 64 || !hasBytes(bytes.length, peOffset, 24)) return partial("pe", "PE signature or COFF file header is unavailable.");
  if (!bytes.subarray(peOffset, peOffset + 4).equals(peSignature)) return unrecognized("MZ image lacks the PE signature.");
  const coffOffset = peOffset + 4;
  const machine = bytes.readUInt16LE(coffOffset);
  const sectionCount = bytes.readUInt16LE(coffOffset + 2);
  const optionalBytes = bytes.readUInt16LE(coffOffset + 16);
  const characteristics = bytes.readUInt16LE(coffOffset + 18);
  const optional = coffOffset + 20;
  const fields = { machine, sectionCount, characteristics };
  if (!hasBytes(bytes.length, optional, optionalBytes) || optionalBytes < 2) return partial("pe", "PE optional header is unavailable.", fields);
  const magic = bytes.readUInt16LE(optional);
  if (magic !== 0x10b && magic !== 0x20b) return partial("pe", "PE optional header variant is unsupported.", fields);
  const plus = magic === 0x20b;
  const bits = plus ? 64 : 32;
  const directoryStart = plus ? 112 : 96;
  if (optionalBytes < directoryStart) return partial("pe", "Truncated PE optional header.", { ...fields, bits });
  const dllCharacteristics = bytes.readUInt16LE(optional + 70);
  const directories = bytes.readUInt32LE(optional + directoryStart - 4);
  const sectionsStart = optional + optionalBytes;
  const available = Math.floor((bytes.length - sectionsStart) / 40);
  const sections = [];
  const reasons = new Set<string>();
  if (directories > Math.floor((optionalBytes - directoryStart) / 8)) reasons.add("PE data directories exceed the optional header.");
  if (available < sectionCount) reasons.add("PE section table extends past the file.");
  if (sectionCount > inventoryLimit) reasons.add("PE section entry limit reached.");
  for (let i = 0; i < Math.min(sectionCount, available, inventoryLimit); i++) {
    const offset = sectionsStart + i * 40;
    const rawName = bytes.subarray(offset, offset + 8);
    const end = rawName.indexOf(0);
    const name = utf8Label(end === -1 ? rawName : rawName.subarray(0, end));
    const virtualAddress = bytes.readUInt32LE(offset + 12);
    const sizeBytes = bytes.readUInt32LE(offset + 16);
    const byteOffset = bytes.readUInt32LE(offset + 20);
    const validFileRange = hasBytes(bytes.length, byteOffset, sizeBytes);
    if (sizeBytes > 0 && !validFileRange) reasons.add("One or more PE section ranges extend past the file.");
    sections.push({ name, virtualAddress, virtualSize: bytes.readUInt32LE(offset + 8), sizeBytes, byteOffset, validFileRange });
  }
  const metadata: Record<string, unknown> = { ...fields, bits, sections };
  if (capability === "inspect-binary-hardening") {
    metadata.dllCharacteristics = hex(dllCharacteristics);
    metadata.dllFlags = { dynamicBase: Boolean(dllCharacteristics & 0x0040), nxCompatible: Boolean(dllCharacteristics & 0x0100),
      highEntropyVirtualAddresses: Boolean(dllCharacteristics & 0x0020), guardCf: Boolean(dllCharacteristics & 0x4000) };
  }
  if (capability === "inspect-pe-imports") {
    const directoryBytes = bytes.subarray(optional + directoryStart, sectionsStart);
    const completeSections = available >= sectionCount && sectionCount <= inventoryLimit;
    Object.assign(metadata, observePeImports(bytes, directoryBytes, directories, completeSections ? sections : [], plus, reasons));
  }
  if (capability === "inspect-managed-artifact") {
    let managedMetadata: Record<string, unknown> = { cliHeaderPresent: false };
    const cliDirectory = directoryStart + 14 * 8;
    const directoryFits = hasBytes(optionalBytes, cliDirectory, 8);
    const cliRva = directories > 14 && directoryFits ? bytes.readUInt32LE(optional + cliDirectory) : 0;
    const cliSize = directories > 14 && directoryFits ? bytes.readUInt32LE(optional + cliDirectory + 4) : 0;
    if (cliRva || cliSize) {
      managedMetadata = { cliHeaderPresent: true };
      const cli = cliSize >= 72 && cliRva > 0 ? mappedOffset(sections, cliRva, cliSize) : null;
      if (cli === null || bytes.readUInt32LE(cli) < 72 || bytes.readUInt32LE(cli) > cliSize) {
        reasons.add("The CLI header cannot be mapped to a bounded file range.");
      } else {
        const runtimeMajor = bytes.readUInt16LE(cli + 4);
        const runtimeMinor = bytes.readUInt16LE(cli + 6);
        const sizeBytes = bytes.readUInt32LE(cli + 12);
        const metadataRva = bytes.readUInt32LE(cli + 8);
        const at = sizeBytes >= 16 && metadataRva > 0 ? mappedOffset(sections, metadataRva, sizeBytes) : null;
        const hasSignature = at !== null && bytes.readUInt32LE(at) === 0x424a5342;
        managedMetadata = { cliHeaderPresent: true, runtimeMajor, runtimeMinor, metadataBytes: sizeBytes, hasSignature };
        if (!hasSignature) reasons.add("The CLI metadata root signature is unavailable.");
      }
    } else {
      reasons.add("No CLI header was observed in the PE data directory.");
    }
    metadata.managedMetadata = managedMetadata;
  }
  return reasons.size ? partial("pe", [...reasons].join(" "), metadata) : observed("pe", metadata);
}

type SectionRange = { virtualAddress: number; virtualSize: number; sizeBytes: number; byteOffset: number; validFileRange: boolean };

function mappedOffset(sections: SectionRange[], rva: number, size: number) {
  const matching = sections.filter((section) => section.validFileRange
    && hasBytes(section.sizeBytes, rva - section.virtualAddress, size)
    && hasBytes(section.virtualSize || section.sizeBytes, rva - section.virtualAddress, size));
  if (matching.length !== 1) return null;
  return matching[0].byteOffset + (rva - matching[0].virtualAddress);
}

type PeImportSymbol =
  | { kind: "named"; name: string; hint: number; lookupByteOffset: number; nameByteOffset: number; nameSizeBytes: number }
  | { kind: "ordinal"; ordinal: number; lookupByteOffset: number };

type PeDllImport = {
  dll: string;
  descriptorByteOffset: number;
  dllNameByteOffset: number;
  dllNameSizeBytes: number;
  symbols: PeImportSymbol[];
};

type PeImport = PeDllImport & { lookupSource: "import-lookup-table" | "import-address-table" };
type PeDelayImport = PeDllImport & { attributes: 1; addressMode: "rva"; lookupSource: "delay-import-name-table" };
type PeDirectory = { rva: number; size: number };
type ImportKind = "import" | "delay import";

// Microsoft PE/COFF import directory, lookup table, and hint/name table.
// https://learn.microsoft.com/en-us/windows/win32/debug/pe-format#import-directory-table
// https://learn.microsoft.com/en-us/windows/win32/debug/pe-format#the-delay-load-directory-table
function observePeImports(
  bytes: Buffer, directoryBytes: Buffer, directoryCount: number, sections: SectionRange[], plus: boolean, reasons: Set<string>,
) {
  const budget = { remaining: inventoryLimit };
  const ordinary = directoryEntry(directoryBytes, directoryCount, 1);
  const imports = observeImportDirectory(bytes, sections, ordinary, plus, budget, reasons);
  const delay = directoryEntry(directoryBytes, directoryCount, 13);
  const delayImportsPresent = delay === null ? null : Boolean(delay.rva || delay.size);
  const delayReasons = new Set<string>();
  const delayImports = observeDelayImportDirectory(bytes, sections, delay, plus, budget, delayReasons);
  const delayImportsStatus = delayReasons.size ? "partial" : "observed";
  for (const reason of delayReasons) reasons.add(reason);
  return { imports, delayImportsPresent, delayImportsStatus, delayImports };
}

function observeImportDirectory(
  bytes: Buffer, sections: SectionRange[], directory: PeDirectory | null, plus: boolean, budget: { remaining: number }, reasons: Set<string>,
) {
  const imports: PeImport[] = [];
  for (const offset of importDescriptors(bytes, sections, directory, "import", 20, reasons)) {
    const lookupRva = bytes.readUInt32LE(offset);
    const timestamp = bytes.readUInt32LE(offset + 4);
    const nameRva = bytes.readUInt32LE(offset + 12);
    const addressRva = bytes.readUInt32LE(offset + 16);
    const dll = importName(bytes, sections, nameRva, 0);
    if (!dll) {
      reasons.add("A PE import DLL name lacks bounded, unambiguous ASCII evidence.");
      continue;
    }
    if (!addressRva) reasons.add("A PE import descriptor lacks an import address table RVA.");
    let symbols: PeImportSymbol[] = [];
    if (!lookupRva && timestamp) reasons.add("A bound import address table cannot be read as a PE import lookup table.");
    else symbols = observeImportSymbols(bytes, sections, lookupRva || addressRva, plus, budget, reasons, "import");
    imports.push({
      dll: dll.name, descriptorByteOffset: offset, dllNameByteOffset: dll.offset, dllNameSizeBytes: dll.size,
      lookupSource: lookupRva ? "import-lookup-table" : "import-address-table", symbols,
    });
  }
  return imports;
}

function observeDelayImportDirectory(
  bytes: Buffer, sections: SectionRange[], directory: PeDirectory | null, plus: boolean, budget: { remaining: number }, reasons: Set<string>,
) {
  const imports: PeDelayImport[] = [];
  for (const offset of importDescriptors(bytes, sections, directory, "delay import", 32, reasons)) {
    const attributes = bytes.readUInt32LE(offset);
    if (attributes !== 1) {
      reasons.add(attributes === 0 ? "A PE delay import descriptor uses unsupported legacy VA fields."
        : "A PE delay import descriptor contains reserved attributes.");
      continue;
    }
    const dll = importName(bytes, sections, bytes.readUInt32LE(offset + 4), 0);
    if (!dll) {
      reasons.add("A PE delay import DLL name lacks bounded, unambiguous ASCII evidence.");
      continue;
    }
    if (!bytes.readUInt32LE(offset + 8) || !bytes.readUInt32LE(offset + 12)) {
      reasons.add("A PE delay import descriptor lacks a module handle or delay address table RVA.");
    }
    const symbols = observeImportSymbols(bytes, sections, bytes.readUInt32LE(offset + 16), plus, budget, reasons, "delay import");
    imports.push({
      dll: dll.name, descriptorByteOffset: offset, dllNameByteOffset: dll.offset, dllNameSizeBytes: dll.size,
      attributes, addressMode: "rva", lookupSource: "delay-import-name-table", symbols,
    });
  }
  return imports;
}

function importDescriptors(
  bytes: Buffer, sections: SectionRange[], directory: PeDirectory | null, kind: ImportKind, size: number, reasons: Set<string>,
) {
  const offsets: number[] = [];
  if (!directory) {
    reasons.add(`The PE ${kind} data directory is unavailable.`);
    return offsets;
  }
  if (!directory.rva && !directory.size) return offsets;
  const range = importRange(sections, directory.rva);
  if (!range || directory.size < size) {
    reasons.add(`The PE ${kind} directory does not have a bounded and unambiguous descriptor range.`);
    return offsets;
  }
  const end = Math.min(range.end, range.start + directory.size);
  if (directory.size > range.end - range.start) reasons.add(`The PE ${kind} directory extends beyond its unambiguous file range.`);

  for (let index = 0; index <= inventoryLimit; index++) {
    const offset = range.start + index * size;
    if (!hasBytes(end, offset, size)) {
      reasons.add(`The PE ${kind} descriptor table lacks its terminator in the declared range.`);
      break;
    }
    if (bytes.subarray(offset, offset + size).every((byte) => byte === 0)) break;
    if (index === inventoryLimit) {
      reasons.add(`PE ${kind} descriptor limit reached.`);
      break;
    }
    offsets.push(offset);
  }
  return offsets;
}

function directoryEntry(bytes: Buffer, count: number, index: number): PeDirectory | null {
  const offset = index * 8;
  if (index >= count) return { rva: 0, size: 0 };
  if (!hasBytes(bytes.length, offset, 8)) return null;
  return { rva: bytes.readUInt32LE(offset), size: bytes.readUInt32LE(offset + 4) };
}

function observeImportSymbols(
  bytes: Buffer, sections: SectionRange[], rva: number, plus: boolean, budget: { remaining: number }, reasons: Set<string>, kind: ImportKind,
) {
  const symbols: PeImportSymbol[] = [];
  const range = importRange(sections, rva);
  const width = plus ? 8 : 4;
  const table = kind === "import" ? "import lookup table" : "delay import name table";
  if (!range || !hasBytes(range.end, range.start, width)) {
    reasons.add(`A PE ${table} lacks a bounded, unambiguous file range.`);
    return symbols;
  }
  const ordinalFlag = plus ? 0x8000000000000000n : 0x80000000n;
  for (let offset = range.start; hasBytes(range.end, offset, width); offset += width) {
    const value = plus ? bytes.readBigUInt64LE(offset) : BigInt(bytes.readUInt32LE(offset));
    if (value === 0n) return symbols;
    if (budget.remaining === 0) {
      reasons.add(`PE ${kind} symbol limit reached.`);
      return symbols;
    }
    budget.remaining--;
    if (value & ordinalFlag) {
      const ordinal = value & 0xffffn;
      if (value !== (ordinalFlag | ordinal)) reasons.add(`A PE ${kind} ordinal contains reserved bits.`);
      else symbols.push({ kind: "ordinal", ordinal: Number(ordinal), lookupByteOffset: offset });
      continue;
    }
    if (value > 0x7fffffffn) {
      reasons.add(`A PE ${kind} name RVA contains reserved bits.`);
      continue;
    }
    const label = importName(bytes, sections, Number(value), 2);
    if (!label) {
      reasons.add(`A PE ${kind} name lacks bounded, unambiguous ASCII evidence.`);
      continue;
    }
    symbols.push({
      kind: "named", name: label.name, hint: bytes.readUInt16LE(label.offset - 2), lookupByteOffset: offset,
      nameByteOffset: label.offset, nameSizeBytes: label.size,
    });
  }
  reasons.add(`A PE ${table} lacks its terminator in the mapped range.`);
  return symbols;
}

function importName(bytes: Buffer, sections: SectionRange[], rva: number, prefixSize: number) {
  const range = importRange(sections, rva);
  if (!range || !hasBytes(range.end, range.start, prefixSize + 1)) return null;
  const offset = range.start + prefixSize;
  const field = bytes.subarray(offset, Math.min(range.end, offset + labelLimit + 1));
  const end = field.indexOf(0);
  if (end <= 0) return null;
  const label = field.subarray(0, end);
  if (label.some((byte) => byte > 0x7f)) return null;
  return { name: label.toString("ascii"), offset, size: end + 1 };
}

function importRange(sections: SectionRange[], rva: number) {
  if (rva === 0) return null;
  let match: SectionRange | undefined;
  let endRva = 0x100000000;
  for (const section of sections) {
    const virtualSize = section.virtualSize || section.sizeBytes;
    if (!virtualSize) continue;
    const offset = rva - section.virtualAddress;
    if (offset < 0) {
      endRva = Math.min(endRva, section.virtualAddress);
    } else if (offset < virtualSize) {
      if (match) return null;
      match = section;
      endRva = Math.min(endRva, section.virtualAddress + Math.min(virtualSize, section.sizeBytes));
    }
  }
  if (!match?.validFileRange || endRva <= rva) return null;
  return { start: match.byteOffset + rva - match.virtualAddress, end: match.byteOffset + endRva - match.virtualAddress };
}
