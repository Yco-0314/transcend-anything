import { isElf, observeElf } from "./artifact-elf.ts";
import { hasBytes, hex } from "./artifact-format.ts";
import { isMachO, observeMachO } from "./artifact-macho.ts";

export type CodeStart = { boundary: "elf-symbol" | "elf-unwind" | "macho-function-start"; name?: string; end?: bigint };
export type CodeSection = { name: string; byteOffset: number; size: number; address: bigint; starts: Map<string, CodeStart> };
type Architecture = "arm64" | "x86_64";
export type CodeLayout = { format: "elf" | "macho" | "unknown"; architecture: Architecture | null;
  sections: CodeSection[]; issues: Set<string> };

function elfLayout(bytes: Buffer, layout: CodeLayout) {
  if (bytes.length < 64 || bytes[4] !== 2 || bytes[5] !== 1) throw new Error("Requires a little-endian ELF64 image.");
  const machine = bytes.readUInt16LE(18), type = bytes.readUInt16LE(16);
  layout.architecture = machine === 62 ? "x86_64" : machine === 183 ? "arm64" : null;
  if (!layout.architecture || (type !== 2 && type !== 3)) throw new Error("Requires a linked x86-64 or AArch64 executable or shared object.");
  const sections = observeElf(bytes, "inspect-native-sections") as Record<string, unknown>;
  if (sections.status !== "observed") throw new Error("Incomplete ELF section map.");
  for (const s of sections.sections as { name:string; type:number; flags:number|string; validFileRange:boolean; byteOffset:number; sizeBytes:number; address:string }[]) {
    if (s.type === 1 && (BigInt(s.flags) & 4n) !== 0n && s.validFileRange && s.sizeBytes > 0) {
      layout.sections.push({ name: s.name, address: BigInt(s.address), byteOffset: s.byteOffset, size: s.sizeBytes, starts: new Map() });
    }
  }
  const symbols = observeElf(bytes, "inspect-elf-symbols") as Record<string, unknown>;
  if (symbols.status !== "observed") layout.issues.add("ELF function symbol inventory is partial.");
  for (const fn of (symbols.functions ?? []) as {defined:boolean; name:string; value:string; size:string; sectionName:string}[]) {
    if (!fn.defined) continue;
    const start = BigInt(fn.value), size = BigInt(fn.size);
    const section = layout.sections.find(s => s.name === fn.sectionName && start >= s.address && start < s.address + BigInt(s.size));
    if (!section) continue;
    const end = start + size;
    if (end > section.address + BigInt(section.size)) {
      layout.issues.add("An ELF function exceeds its executable section.");
      continue;
    }
    section.starts.set(hex(start), { boundary: "elf-symbol", name: fn.name, end: size ? end : undefined });
  }
  const unwind = observeElf(bytes, "inspect-elf-unwind-ranges") as Record<string, unknown>;
  if (unwind.status !== "observed") layout.issues.add("ELF unwind inventory is partial.");
  for (const range of (unwind.ranges ?? []) as {start:string; end:string}[]) {
    const start = BigInt(range.start), end = BigInt(range.end);
    const section = layout.sections.find(s => s.address <= start && start < end && end <= s.address + BigInt(s.size));
    if (section && !section.starts.has(range.start)) section.starts.set(range.start, { boundary: "elf-unwind", end });
  }
}

function machLayout(bytes: Buffer, layout: CodeLayout) {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf) throw new Error("Requires a thin, little-endian Mach-O 64-bit image.");
  const cpu = bytes.readUInt32LE(4), type = bytes.readUInt32LE(12);
  layout.architecture = cpu === 0x01000007 ? "x86_64" : cpu === 0x0100000c ? "arm64" : null;
  if (!layout.architecture || ![2, 6, 8].includes(type)) throw new Error("Requires a linked x86-64 or arm64 Mach-O executable, library or bundle.");
  const container = observeMachO(bytes) as Record<string, unknown>;
  if (container.status !== "observed") throw new Error("Incomplete Mach-O load commands.");
  const [{ commands }] = container.slices as { commands:{kind:string;byteOffset:number;sizeBytes:number}[] }[];
  const fixedName = (at:number) => bytes.toString("utf8", at, at + 16).split("\0")[0];
  let textAddress: bigint | undefined;
  let starts: { offset:number; size:number } | undefined;
  for (const cmd of commands) {
    const at = cmd.byteOffset;
    if (cmd.kind === "LC_FUNCTION_STARTS") {
      if (cmd.sizeBytes !== 16 || starts) throw new Error("Invalid Mach-O function-starts command.");
      starts = { offset: bytes.readUInt32LE(at + 8), size: bytes.readUInt32LE(at + 12) };
    }
    if (cmd.kind !== "LC_SEGMENT_64") continue;
    if (cmd.sizeBytes < 72) throw new Error("Incomplete Mach-O segment.");
    const segment = fixedName(at + 8), count = bytes.readUInt32LE(at + 64);
    if (cmd.sizeBytes !== 72 + 80 * count) throw new Error("Invalid Mach-O section table.");
    const vm = bytes.readBigUInt64LE(at + 24), file = bytes.readBigUInt64LE(at + 40), fileSize = bytes.readBigUInt64LE(at + 48);
    if (segment === "__TEXT") textAddress = vm;
    for (let i = 0; i < count; i++) {
      const entry = at + 72 + 80 * i;
      if ((bytes.readUInt32LE(entry + 64) & 0x80000400) === 0) continue;
      const address = bytes.readBigUInt64LE(entry + 32), size = Number(bytes.readBigUInt64LE(entry + 40));
      const byteOffset = bytes.readUInt32LE(entry + 48);
      if (fixedName(entry + 16) !== segment || !hasBytes(bytes.length, byteOffset, size) || address < vm ||
          BigInt(byteOffset) !== file + address - vm || BigInt(byteOffset) + BigInt(size) > file + fileSize) {
        throw new Error("Mach-O executable section differs from its segment mapping.");
      }
      if (size) layout.sections.push({ name: segment + "," + fixedName(entry), address, size, byteOffset, starts: new Map() });
    }
  }
  if (!starts || !starts.size || textAddress === undefined) {
    layout.issues.add("Mach-O function-start metadata unavailable.");
    return;
  }
  if (!hasBytes(bytes.length, starts.offset, starts.size)) throw new Error("Invalid Mach-O function-starts range.");
  let address = textAddress, delta = 0n, shift = 0n, count = 0;
  for (let p = starts.offset; p < starts.offset + starts.size; p++) {
    const b = bytes[p];
    delta |= BigInt(b & 127) << shift;
    if (shift > 63n || count > 32_768) throw new Error("Mach-O function-start table exceeds its limits.");
    if (b & 128) { shift += 7n; continue; }
    if (!delta) return;
    address += delta;
    const section = layout.sections.find(s => address >= s.address && address < s.address + BigInt(s.size));
    if (section) section.starts.set(hex(address), { boundary: "macho-function-start" });
    else layout.issues.add("A Mach-O function start lies outside the captured code sections.");
    delta = 0n;
    shift = 0n;
    count++;
  }
  throw new Error("Missing end of Mach-O function-start table.");
}

export function nativeCodeLayout(bytes: Buffer): CodeLayout {
  const layout: CodeLayout = { format: isElf(bytes) ? "elf" : isMachO(bytes) ? "macho" : "unknown",
    architecture: null, sections: [], issues: new Set() };
  try {
    if (layout.format === "elf") elfLayout(bytes, layout);
    else if (layout.format === "macho") machLayout(bytes, layout);
    const ranges = [...layout.sections].sort((a,b) => a.address < b.address ? -1 : 1);
    const sectionNames = new Set(layout.sections.map(s => s.name));
    if (sectionNames.size !== ranges.length || ranges.some((s,i) => i && s.address < ranges[i-1].address + BigInt(ranges[i-1].size))) {
      throw new Error("Ambiguous executable section mapping.");
    }
  } catch (error) {
    layout.sections = [];
    layout.issues.add((error as Error).message);
  }
  return layout;
}
