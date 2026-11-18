import { hasBytes, inventoryLimit, nulLabel } from "./artifact-format.ts";
import { readElfVersionNeeds } from "./artifact-elf-version-needs.ts";

type VersionSection = {
  index: number;
  type: number;
  byteOffset: number | null;
  sizeBytes: number | null;
  validFileRange: boolean;
  link: number;
  info: number;
  entryBytes: number | null;
};

type VersionIo = { u16: (at: number) => number; u32: (at: number) => number };
export type ElfVersionDefinition = { name: string; index: number; base: boolean;
  entryByteOffset: number; nameByteOffset: number; nameSizeBytes: number };

// GNU ELF versym and verdef layouts. Version references are a separate contract.
// https://sourceware.org/elfutils/DwarfExtensions/Versioning.html
export function readElfVersions(bytes: Buffer, sections: VersionSection[], io: VersionIo, errors: Set<string>) {
  const { u16, u32 } = io;
  const byTable = new Map<number, number[]>();
  const definitions: ElfVersionDefinition[] = [];
  const byIndex = new Map<number, { name: string }>();

  for (const section of sections) {
    if (section.type !== 0x6fffffff) continue;
    const linked = sections[section.link];
    if (!section.validFileRange || section.byteOffset === null || section.sizeBytes === null
        || section.entryBytes !== 2 || section.sizeBytes % 2 !== 0
        || !linked || linked.type !== 11 || !linked.validFileRange
        || linked.byteOffset === null || linked.sizeBytes === null || linked.entryBytes === null) {
      errors.add("A GNU version table or its linked dynamic symbols are unavailable.");
      continue;
    }
    const count = section.sizeBytes / 2;
    if (linked.sizeBytes % linked.entryBytes !== 0 || count !== linked.sizeBytes / linked.entryBytes) {
      errors.add("A GNU version table does not match its dynamic symbol count.");
    }
    if (byTable.has(section.link)) {
      errors.add("A dynamic symbol table has ambiguous GNU version tables.");
      continue;
    }
    const values = Array.from({ length: Math.min(count, inventoryLimit) }, (_, index) =>
      u16(Number(section.byteOffset) + index * 2));
    if (count > inventoryLimit) errors.add("GNU version entry limit reached.");
    byTable.set(section.link, values);
  }

  for (const section of sections) {
    if (section.type !== 0x6ffffffd) continue;
    const strings = sections[section.link];
    if (!section.validFileRange || section.byteOffset === null || section.sizeBytes === null
        || !strings || strings.type !== 3 || !strings.validFileRange
        || strings.byteOffset === null || strings.sizeBytes === null) {
      errors.add("A GNU version definition table or its strings are unavailable.");
      continue;
    }
    if (section.info > inventoryLimit) {
      errors.add("GNU version definition limit reached.");
      continue;
    }
    const sectionEnd = section.byteOffset + section.sizeBytes;
    const stringStart = strings.byteOffset;
    const stringEnd = stringStart + strings.sizeBytes;
    let at = section.byteOffset;
    let read = 0;
    for (let index = 0; index < section.info; index++) {
      if (!hasBytes(sectionEnd, at, 20)) {
        errors.add("A GNU version definition is truncated.");
        break;
      }
      const count = u16(at + 6);
      const aux = at + u32(at + 12);
      if (u16(at) !== 1 || count < 1 || !hasBytes(sectionEnd, aux, 8)) {
        errors.add("A GNU version definition has an invalid header or auxiliary entry.");
        break;
      }
      const nameOffset = u32(aux);
      const nameByteOffset = stringStart + nameOffset;
      const name = nameOffset < strings.sizeBytes ? nulLabel(bytes, nameByteOffset, stringEnd) : null;
      if (!name) {
        errors.add("A GNU version definition name is unavailable or invalid.");
        break;
      }
      const definition = { name, index: u16(at + 4), base: (u16(at + 2) & 1) !== 0,
        entryByteOffset: at, nameByteOffset, nameSizeBytes: Buffer.byteLength(name) + 1 };
      if (byIndex.has(definition.index)) errors.add("A GNU version definition index is repeated.");
      else {
        byIndex.set(definition.index, definition);
        definitions.push(definition);
      }
      read++;
      if (index + 1 === section.info) break;
      const next = u32(at + 16);
      if (next <= 0 || !hasBytes(sectionEnd, at + next, 20)) {
        errors.add("A GNU version definition chain ends before its declared count.");
        break;
      }
      at += next;
    }
    if (read !== section.info) errors.add("GNU version definition inventory is incomplete.");
  }
  const needs = readElfVersionNeeds(bytes, sections, { u16, u32 }, byTable, errors);
  for (const [index, name] of needs.namesByIndex) {
    const previous = byIndex.get(index);
    if (previous && previous.name !== name) errors.add("GNU version definitions and requirements disagree on a version name.");
    else byIndex.set(index, { name });
  }
  return { byTable, byIndex, definitions, requirements: needs.requirements };
}
