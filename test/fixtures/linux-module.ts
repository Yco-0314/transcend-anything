export const sectionNames = Buffer.from("\0.shstrtab\0.modinfo\0.rodata\0");

export function moduleElf(data: Buffer, bits = 64, little = true, sectionCount = 3, nameTable = sectionNames) {
  const wide = bits === 64;
  const header = wide ? 64 : 52;
  const entry = wide ? 64 : 40;
  const sizes = wide ? 52 : 40;
  const namesAt = header + sectionCount * entry;
  const start = namesAt + nameTable.length;
  const bytes = Buffer.alloc(start + data.length);
  const u16 = (at: number, n: number) => little ? bytes.writeUInt16LE(n, at) : bytes.writeUInt16BE(n, at);
  const u32 = (at: number, n: number) => little ? bytes.writeUInt32LE(n, at) : bytes.writeUInt32BE(n, at);
  function word(at: number, n: number) {
    if (!wide) u32(at, n);
    else if (little) bytes.writeBigUInt64LE(BigInt(n), at);
    else bytes.writeBigUInt64BE(BigInt(n), at);
  }
  function section(index: number, name: string, type: number, offset: number, size: number, flags = 0) {
    const at = header + index * entry;
    u32(at, nameTable.indexOf(name));
    u32(at + 4, type);
    word(at + 8, flags);
    word(at + (wide ? 24 : 16), offset);
    word(at + (wide ? 32 : 20), size);
  }
  bytes.set([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, little ? 1 : 2, 1]);
  u16(16, 1);
  u16(18, wide ? 62 : 40);
  u32(20, 1);
  word(wide ? 40 : 32, header);
  u16(sizes, header);
  u16(sizes + 6, entry);
  u16(sizes + 8, sectionCount);
  u16(sizes + 10, 1);
  section(1, ".shstrtab", 3, namesAt, nameTable.length);
  section(sectionCount - 1, ".modinfo", 1, start, data.length, 2);
  nameTable.copy(bytes, namesAt);
  data.copy(bytes, start);
  return { bytes, section, header, sizes, start, u16 };
}
