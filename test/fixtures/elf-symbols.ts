export function elfWithFunctionReferences(bits: 32 | 64 = 64, little = true, dynamic = false, versioned = false) {
  const wide = bits === 64;
  const headerBytes = wide ? 64 : 52;
  const sectionEntryBytes = wide ? 64 : 40;
  const symbolEntryBytes = wide ? 24 : 16;
  const relocationEntryBytes = wide ? 24 : 8;
  const textOffset = headerBytes;
  const textBytes = 16;
  const baseStrings = Buffer.from("\0main\0helper\0puts\0value\0");
  const strings = versioned ? Buffer.concat([baseStrings, Buffer.from("V1\0V2\0LIBC\0")]) : baseStrings;
  const stringOffset = textOffset + textBytes;
  const symbolOffset = stringOffset + strings.length;
  const symbolCount = versioned ? 6 : 5;
  const relocationOffset = symbolOffset + symbolCount * symbolEntryBytes;
  const versionOffset = relocationOffset + 2 * relocationEntryBytes;
  const versionBytes = versioned ? symbolCount * 2 : 0;
  const versionDefinitionOffset = versioned ? (versionOffset + versionBytes + 3) & ~3 : versionOffset + versionBytes;
  const versionDefinitionBytes = versioned ? 56 : 0;
  const versionNeedOffset = versioned ? (versionDefinitionOffset + versionDefinitionBytes + 3) & ~3
    : versionDefinitionOffset + versionDefinitionBytes;
  const versionNeedBytes = versioned ? 32 : 0;
  const sectionNames = Buffer.from("\0.text\0.symtab\0.dynsym\0.strtab\0.rela.text\0.rel.text\0.shstrtab\0"
    + (versioned ? ".gnu.version\0.gnu.version_d\0.gnu.version_r\0" : ""));
  const nameOffset = (name: string) => sectionNames.indexOf(Buffer.from(name + "\0"));
  const sectionNameOffset = versionNeedOffset + versionNeedBytes;
  const sectionOffset = (sectionNameOffset + sectionNames.length + 7) & ~7;
  const sectionCount = versioned ? 9 : 6;
  const bytes = Buffer.alloc(sectionOffset + sectionCount * sectionEntryBytes);
  const u16 = (at: number, value: number) => little ? bytes.writeUInt16LE(value, at) : bytes.writeUInt16BE(value, at);
  const u32 = (at: number, value: number) => little ? bytes.writeUInt32LE(value, at) : bytes.writeUInt32BE(value, at);
  const word = (at: number, value: number | bigint) => {
    const v = BigInt(value);
    if (wide) {
      if (little) bytes.writeBigUInt64LE(v, at);
      else bytes.writeBigUInt64BE(v, at);
    } else u32(at, Number(v));
  };
  const signedWord = (at: number, value: number) => word(at, BigInt.asUintN(bits, BigInt(value)));

  bytes.set([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, little ? 1 : 2, 1]);
  u16(16, 1);
  u16(18, wide ? 62 : 3);
  u32(20, 1);
  word(wide ? 40 : 32, sectionOffset);
  const sizes = wide ? 52 : 40;
  u16(sizes, headerBytes);
  u16(sizes + 6, sectionEntryBytes);
  u16(sizes + 8, sectionCount);
  u16(sizes + 10, 5);
  strings.copy(bytes, stringOffset);
  sectionNames.copy(bytes, sectionNameOffset);

  function symbol(index: number, name: number, info: number, section: number, value: number, size: number) {
    const at = symbolOffset + index * symbolEntryBytes;
    u32(at, name);
    if (wide) {
      bytes[at + 4] = info;
      u16(at + 6, section);
      word(at + 8, value);
      word(at + 16, size);
    } else {
      word(at + 4, value);
      word(at + 8, size);
      bytes[at + 12] = info;
      u16(at + 14, section);
    }
  }
  symbol(1, 1, 0x12, 1, 0x1000, 16);
  symbol(2, 6, 0x02, 1, 0x1010, 8);
  symbol(3, 13, 0x12, 0, 0, 0);
  symbol(4, 18, 0x11, 1, 0x1000, 4);

  function relocation(index: number, symbolIndex: number, offset: number, type: number, addend: number) {
    const at = relocationOffset + index * relocationEntryBytes;
    word(at, offset);
    word(at + (wide ? 8 : 4), wide ? (BigInt(symbolIndex) << 32n) | BigInt(type) : (symbolIndex << 8) | type);
    if (wide) signedWord(at + 16, addend);
  }
  relocation(0, 2, 0x1004, 7, -4);
  relocation(1, 3, 0x1008, 8, 4);

  if (versioned) {
    symbol(5, 1, 0x12, 1, 0x1000, 16);
    [0, 2, 0, 0x8003, 1, 0x8003].forEach((value, index) => u16(versionOffset + index * 2, value));
    const elfHash = (text: string) => {
      let hash = 0;
      for (const byte of Buffer.from(text)) {
        hash = (hash << 4) + byte;
        const high = hash & 0xf0000000;
        if (high) hash ^= high >>> 24;
        hash &= ~high;
      }
      return hash >>> 0;
    };
    for (const [index, name] of [[2, "V1"], [3, "V2"]] as const) {
      const at = versionDefinitionOffset + (index - 2) * 28;
      u16(at, 1);
      u16(at + 2, 0);
      u16(at + 4, index);
      u16(at + 6, 1);
      u32(at + 8, elfHash(name));
      u32(at + 12, 20);
      u32(at + 16, index === 2 ? 28 : 0);
      u32(at + 20, index === 2 ? 24 : 27);
      u32(at + 24, 0);
    }
    u16(versionNeedOffset, 1);
    u16(versionNeedOffset + 2, 1);
    u32(versionNeedOffset + 4, 30);
    u32(versionNeedOffset + 8, 16);
    u32(versionNeedOffset + 12, 0);
    u32(versionNeedOffset + 16, elfHash("V2"));
    u16(versionNeedOffset + 20, 0);
    u16(versionNeedOffset + 22, 3);
    u32(versionNeedOffset + 24, 27);
    u32(versionNeedOffset + 28, 0);
  }

  function section(index: number, name: number, type: number, flags: number, address: number,
      offset: number, size: number, link = 0, info = 0, alignment = 1, entryBytes = 0) {
    const at = sectionOffset + index * sectionEntryBytes;
    u32(at, name);
    u32(at + 4, type);
    word(at + 8, flags);
    word(at + (wide ? 16 : 12), address);
    word(at + (wide ? 24 : 16), offset);
    word(at + (wide ? 32 : 20), size);
    u32(at + (wide ? 40 : 24), link);
    u32(at + (wide ? 44 : 28), info);
    word(at + (wide ? 48 : 32), alignment);
    word(at + (wide ? 56 : 36), entryBytes);
  }
  section(1, nameOffset(".text"), 1, 6, 0x1000, textOffset, textBytes, 0, 0, 16);
  section(2, nameOffset(dynamic ? ".dynsym" : ".symtab"), dynamic ? 11 : 2, 0, 0, symbolOffset,
    symbolCount * symbolEntryBytes, 3, 3, wide ? 8 : 4, symbolEntryBytes);
  section(3, nameOffset(".strtab"), 3, 0, 0, stringOffset, strings.length);
  section(4, nameOffset(wide ? ".rela.text" : ".rel.text"), wide ? 4 : 9, 0, 0, relocationOffset,
    2 * relocationEntryBytes, 2, 1, wide ? 8 : 4, relocationEntryBytes);
  section(5, nameOffset(".shstrtab"), 3, 0, 0, sectionNameOffset, sectionNames.length);
  if (versioned) {
    section(6, nameOffset(".gnu.version"), 0x6fffffff, 0, 0, versionOffset, symbolCount * 2, 2, 0, 2, 2);
    section(7, nameOffset(".gnu.version_d"), 0x6ffffffd, 0, 0, versionDefinitionOffset, 56, 3, 2, 4);
    section(8, nameOffset(".gnu.version_r"), 0x6ffffffe, 0, 0, versionNeedOffset, 32, 3, 1, 4);
  }

  return { bytes, stringOffset, symbolOffset, symbolEntryBytes, relocationOffset, relocationEntryBytes,
    sectionOffset, sectionEntryBytes, versionOffset, versionDefinitionOffset, versionNeedOffset };
}
