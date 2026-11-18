import { hasBytes, hex, inventoryLimit, nulLabel } from "./artifact-format.ts";
import { readElfVersions } from "./artifact-elf-versions.ts";

export type ElfSymbolSection = {
  index: number;
  type: number;
  name: string | null;
  address: string;
  byteOffset: number | null;
  sizeBytes: number | null;
  validFileRange: boolean;
  link: number;
  info: number;
  entryBytes: number | null;
};

type ElfSymbolIo = {
  bits: 32 | 64;
  little: boolean;
  u16: (at: number) => number;
  u32: (at: number) => number;
  word: (at: number) => bigint;
};

type FunctionFact = {
  name: string;
  binding: string;
  defined: boolean;
  sectionIndex: number;
  sectionName: string | null;
  value: string;
  size: string;
  symbolTableIndex: number;
  symbolTableName: string | null;
  symbolIndex: number;
  entryByteOffset: number;
  nameByteOffset: number;
  nameSizeBytes: number;
};

type SymbolTarget = { name: string; type: string };
type SymbolTable = {
  section: ElfSymbolSection;
  count: number;
  symbols: Map<number, SymbolTarget | null>;
  complete: boolean;
};

function symbolType(type: number) {
  return type === 0 ? "notype" : type === 1 ? "object" : type === 2 ? "function"
    : type === 3 ? "section" : type === 4 ? "file" : type === 5 ? "common" : type === 6 ? "tls"
    : type === 10 ? "gnu-ifunc" : `reserved-${type}`;
}

// ELF gABI symbol table and relocation entries.
// https://gabi.xinuos.com/v42/elf/05-symtab.html
// https://gabi.xinuos.com/v42/elf/06-reloc.html
export function readElfSymbols(bytes: Buffer, sections: ElfSymbolSection[], io: ElfSymbolIo, errors: Set<string>) {
  const { bits, u16, u32, word } = io;
  const wide = bits === 64;
  const functions: FunctionFact[] = [];
  const exports: Record<string, unknown>[] = [];
  const references: Record<string, unknown>[] = [];
  const tables = new Map<number, SymbolTable>();
  const versionData = readElfVersions(bytes, sections, { u16, u32 }, errors);
  let inspectedSymbols = 0;
  let inspectedRelocations = 0;

  for (const section of sections) {
    if (section.type !== 2 && section.type !== 11) continue;
    const minimumEntryBytes = wide ? 24 : 16;
    const count = tableCount(section, minimumEntryBytes, "symbol", errors);
    const strings = sections[section.link];
    if (count === null || !strings || strings.type !== 3 || !strings.validFileRange
        || strings.byteOffset === null || strings.sizeBytes === null) {
      errors.add("An ELF symbol table or its linked string table is unavailable.");
      continue;
    }
    const table: SymbolTable = { section, count, symbols: new Map(), complete: true };
    tables.set(section.index, table);
    const stringStart = strings.byteOffset;
    const stringEnd = stringStart + strings.sizeBytes;
    for (let index = 0; index < count; index++) {
      if (inspectedSymbols >= inventoryLimit) {
        errors.add("ELF symbol entry limit reached.");
        table.complete = false;
        break;
      }
      inspectedSymbols++;
      const at = Number(section.byteOffset) + index * Number(section.entryBytes);
      const info = bytes[at + (wide ? 4 : 12)];
      const type = info & 0x0f;
      const nameOffset = u32(at);
      if (nameOffset === 0) {
        if (type === 2) errors.add("An ELF function symbol has no name.");
        table.symbols.set(index, null);
        continue;
      }
      const nameByteOffset = stringStart + nameOffset;
      const name = nameOffset < strings.sizeBytes ? nulLabel(bytes, nameByteOffset, stringEnd) : null;
      if (!name) {
        errors.add("An ELF symbol name is unavailable or invalid.");
        table.symbols.set(index, null);
        continue;
      }
      table.symbols.set(index, { name, type: symbolType(type) });
      const bindingId = info >> 4;
      const sectionIndex = u16(at + (wide ? 6 : 14));
      const value = word(at + (wide ? 8 : 4));
      const size = word(at + (wide ? 16 : 8));
      const visibilityId = bytes[at + (wide ? 5 : 13)] & 3;
      const rawVersion = versionData.byTable.get(section.index)?.[index];
      const versionIndex = rawVersion !== undefined && rawVersion > 1 ? rawVersion & 0x7fff : null;
      const definition = versionIndex === null ? undefined : versionData.byIndex.get(versionIndex);
      if (versionIndex !== null && !definition) {
        errors.add("A dynamic symbol refers to an unavailable GNU version definition or requirement.");
      }
      const versionFields = {
        version: definition?.name ?? null, versionIndex,
        versionHidden: versionIndex === null ? null : (rawVersion & 0x8000) !== 0,
        defaultVersion: versionIndex === null || !definition ? null : (rawVersion & 0x8000) === 0,
      };
      if (section.type === 11 && sectionIndex !== 0 && (bindingId === 1 || bindingId === 2 || bindingId === 10)
          && (visibilityId === 0 || visibilityId === 3)) {
        exports.push({
          name, type: symbolType(type),
          binding: bindingId === 1 ? "global" : bindingId === 2 ? "weak" : "unique",
          visibility: visibilityId === 0 ? "default" : "protected",
          value: hex(value), size: hex(size), sectionIndex,
          sectionName: sections[sectionIndex]?.name ?? null,
          symbolTableIndex: section.index, symbolIndex: index, entryByteOffset: at,
          nameByteOffset, nameSizeBytes: Buffer.byteLength(name) + 1,
          ...versionFields,
        });
      }
      if (type !== 2) continue;
      functions.push({
        name,
        binding: bindingId === 0 ? "local" : bindingId === 1 ? "global" : bindingId === 2 ? "weak" : `reserved-${bindingId}`,
        defined: sectionIndex !== 0,
        sectionIndex,
        sectionName: sectionIndex === 0 ? null : sections[sectionIndex]?.name ?? null,
        value: hex(value),
        size: hex(size),
        symbolTableIndex: section.index,
        symbolTableName: section.name,
        symbolIndex: index,
        entryByteOffset: at,
        nameByteOffset,
        nameSizeBytes: Buffer.byteLength(name) + 1,
        ...versionFields,
      });
    }
  }

  for (const section of sections) {
    if (section.type !== 4 && section.type !== 9) continue;
    const minimumEntryBytes = section.type === 4 ? wide ? 24 : 12 : wide ? 16 : 8;
    const count = tableCount(section, minimumEntryBytes, "relocation", errors);
    const table = tables.get(section.link);
    if (count === null || !table) {
      errors.add("An ELF relocation section or its linked symbol table is unavailable.");
      continue;
    }
    for (let index = 0; index < count; index++) {
      if (inspectedRelocations >= inventoryLimit) {
        errors.add("ELF relocation entry limit reached.");
        break;
      }
      inspectedRelocations++;
      const at = Number(section.byteOffset) + index * Number(section.entryBytes);
      const info = word(at + (wide ? 8 : 4));
      const symbolIndex = Number(wide ? info >> 32n : info >> 8n);
      if (!table.symbols.has(symbolIndex)) {
        if (table.complete) errors.add("An ELF relocation refers outside its linked symbol table.");
        continue;
      }
      const target = table.symbols.get(symbolIndex);
      if (!target) continue;
      const addend = section.type === 4
        ? BigInt.asIntN(bits, word(at + (wide ? 16 : 8))).toString()
        : null;
      references.push({
        name: target.name,
        targetType: target.type,
        targetSectionIndex: section.info,
        targetSectionName: sections[section.info]?.name ?? null,
        relocationType: Number(info & (wide ? 0xffffffffn : 0xffn)),
        offset: hex(word(at)),
        addend,
        symbolTableIndex: section.link,
        symbolIndex,
        entryByteOffset: at,
      });
    }
  }
  const versionRequirements = versionData.requirements.map((requirement) => {
    const symbolIndexes = requirement.symbolIndexes as number[];
    const tableIndex = requirement.symbolTableIndex as number | null;
    const table = tableIndex === null ? undefined : tables.get(tableIndex);
    const symbols = symbolIndexes.map((symbolIndex) => ({
      symbolIndex, name: table?.symbols.get(symbolIndex)?.name ?? null,
    }));
    const { symbolIndexes: internal, ...publicFields } = requirement;
    return { ...publicFields, symbols };
  });
  return { symbolTables: tables.size, functions, exports, references,
    versionDefinitions: versionData.definitions, versionRequirements };
}

function tableCount(section: ElfSymbolSection, minimumEntryBytes: number, kind: string, errors: Set<string>) {
  const { byteOffset, sizeBytes, entryBytes } = section;
  if (!section.validFileRange || byteOffset === null || sizeBytes === null
      || entryBytes === null || entryBytes < minimumEntryBytes || sizeBytes % entryBytes !== 0) {
    errors.add(`An ELF ${kind} table has an invalid range or entry size.`);
    return null;
  }
  return sizeBytes / entryBytes;
}
