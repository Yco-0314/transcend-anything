import { hasBytes, inventoryLimit, nulLabel } from "./artifact-format.ts";

type NeedSection = { index: number; type: number; byteOffset: number | null; sizeBytes: number | null;
  validFileRange: boolean; link: number; info: number };
type NeedIo = { u16: (at: number) => number; u32: (at: number) => number };

// SHT_GNU_verneed: Elf_Verneed and Elf_Vernaux, including relative linked lists.
export function readElfVersionNeeds(bytes: Buffer, sections: NeedSection[], io: NeedIo,
    byTable: Map<number, number[]>, errors: Set<string>) {
  const { u16, u32 } = io;
  const requirements: Record<string, unknown>[] = [];
  const namesByIndex = new Map<number, string>();
  for (const section of sections) {
    if (section.type !== 0x6ffffffe) continue;
    const strings = sections[section.link];
    if (!section.validFileRange || section.byteOffset === null || section.sizeBytes === null
        || !strings || strings.type !== 3 || !strings.validFileRange
        || strings.byteOffset === null || strings.sizeBytes === null) {
      errors.add("A GNU version requirement table or its strings are unavailable.");
      continue;
    }
    if (section.info > inventoryLimit) {
      errors.add("GNU version requirement limit reached.");
      continue;
    }
    const sectionEnd = section.byteOffset + section.sizeBytes;
    const stringStart = strings.byteOffset;
    const stringEnd = stringStart + strings.sizeBytes;
    const readString = (offset: number) => offset < strings.sizeBytes
      ? nulLabel(bytes, stringStart + offset, stringEnd) : null;
    let at = section.byteOffset;
    let read = 0;
    for (let entryIndex = 0; entryIndex < section.info; entryIndex++) {
      if (!hasBytes(sectionEnd, at, 16)) {
        errors.add("A GNU version requirement is truncated.");
        break;
      }
      const count = u16(at + 2);
      const auxStart = at + u32(at + 8);
      const libraryOffset = u32(at + 4);
      const library = readString(libraryOffset);
      if (u16(at) !== 1 || count < 1 || !library || !hasBytes(sectionEnd, auxStart, 16)) {
        errors.add("A GNU version requirement has an invalid header, library or auxiliary entry.");
        break;
      }
      let aux = auxStart;
      let auxRead = 0;
      for (let auxIndex = 0; auxIndex < count; auxIndex++) {
        if (requirements.length >= inventoryLimit || !hasBytes(sectionEnd, aux, 16)) {
          errors.add("A GNU version auxiliary entry is truncated or exceeds its limit.");
          break;
        }
        const nameOffset = u32(aux + 8);
        const name = readString(nameOffset);
        if (!name) {
          errors.add("A GNU version requirement name is unavailable or invalid.");
          break;
        }
        const index = u16(aux + 6);
        const previous = namesByIndex.get(index);
        if (previous !== undefined && previous !== name) errors.add("GNU version requirements share an index with different names.");
        else namesByIndex.set(index, name);
        const matches = [...byTable.entries()].filter(([, values]) =>
          values.some(value => (value & 0x7fff) === index));
        if (matches.length > 1) errors.add("A GNU version requirement matches multiple dynamic symbol tables.");
        requirements.push({
          library, name, index, flags: u16(aux + 4), entryByteOffset: at, auxEntryByteOffset: aux,
          libraryByteOffset: stringStart + libraryOffset, librarySizeBytes: Buffer.byteLength(library) + 1,
          nameByteOffset: stringStart + nameOffset, nameSizeBytes: Buffer.byteLength(name) + 1,
          symbolTableIndex: matches.length === 1 ? matches[0][0] : null,
          symbolIndexes: matches.length === 1 ? matches[0][1].flatMap((value, symbolIndex) =>
            (value & 0x7fff) === index ? [symbolIndex] : []) : [],
        });
        auxRead++;
        if (auxIndex + 1 === count) break;
        const next = u32(aux + 12);
        if (next <= 0 || !hasBytes(sectionEnd, aux + next, 16)) {
          errors.add("A GNU version auxiliary chain ends before its declared count.");
          break;
        }
        aux += next;
      }
      if (auxRead !== count) break;
      read++;
      if (entryIndex + 1 === section.info) break;
      const next = u32(at + 12);
      if (next <= 0 || !hasBytes(sectionEnd, at + next, 16)) {
        errors.add("A GNU version requirement chain ends before its declared count.");
        break;
      }
      at += next;
    }
    if (read !== section.info) errors.add("GNU version requirement inventory is incomplete.");
  }
  return { requirements, namesByIndex };
}
