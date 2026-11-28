// Layouts: Apple mach-o/loader.h and nlist.h; Swift ABI/Metadata.h and RemoteInspection/Records.h.
// https://github.com/swiftlang/swift/tree/main/include/swift
import { hasBytes, hex, inventoryLimit, nulLabel, safeNumber } from "./artifact-format.ts";
import { isMachO, observeMachO } from "./artifact-macho.ts";

import { readRuntimeClasses, type ObjcClass } from "./native-language-objc.ts";
import type { NativeSection as Section, NativeCommand as Command } from "./native-language-pointers.ts";
import { readSwiftDeclarations, type SwiftDeclarations } from "./native-language-swift.ts";
type ObjcMethod = { owner: string; category: string | null; selector: string; dispatch: "class" | "instance"; symbol: string;
  symbolByteOffset: number; nameByteOffset: number; implementationAddress: string; implementationByteOffset: number };
type Report = SwiftDeclarations & { format: string; status: "observed" | "partial" | "unrecognized"; reason?: string;
  objcClasses: ObjcClass[]; objcMethodSource: "defined-method-symbols"; objcMethods: ObjcMethod[] };

const zeroFillTypes = new Set([1, 0x0c, 0x12]);
const symbolScanLimit = 65_536;

function reject(message: string): never { throw new Error(message); }

function readSections(bytes: Buffer, commands: Command[]) {
  const sections: Section[] = [];
  for (const command of commands.filter((c) => c.value === 0x19)) {
    const at = command.byteOffset;
    if (command.sizeBytes < 72) reject("Truncated 64-bit segment command.");
    const segment = bytes.toString("latin1", at + 8, at + 24).split("\0", 1)[0];
    const linked = bytes.readUInt32LE(12) !== 1;
    const vmStart = safeNumber(bytes.readBigUInt64LE(at + 24));
    const vmSize = safeNumber(bytes.readBigUInt64LE(at + 32));
    const fileStart = safeNumber(bytes.readBigUInt64LE(at + 40));
    const fileSize = safeNumber(bytes.readBigUInt64LE(at + 48));
    if (vmStart === null || vmSize === null || fileStart === null || fileSize === null || !hasBytes(bytes.length, fileStart, fileSize)) {
      reject("Invalid segment extent.");
    }
    const count = bytes.readUInt32LE(at + 64);
    if (count > inventoryLimit - sections.length || 72 + count * 80 > command.sizeBytes) reject("Invalid or oversized section table.");
    for (let i = 0; i < count; i++) {
      const entry = at + 72 + i * 80;
      const name = bytes.toString("latin1", entry, entry + 16).split("\0", 1)[0];
      const declaredSegment = bytes.toString("latin1", entry + 16, entry + 32).split("\0", 1)[0];
      if (linked && (!segment || declaredSegment !== segment)) reject("Section and segment namespaces disagree.");
      const address = safeNumber(bytes.readBigUInt64LE(entry + 32));
      const size = safeNumber(bytes.readBigUInt64LE(entry + 40));
      const offset = bytes.readUInt32LE(entry + 48);
      const flags = bytes.readUInt32LE(entry + 64);
      const backed = !zeroFillTypes.has(flags & 0xff);
      if (address === null || size === null || !Number.isSafeInteger(address + size) || (backed && !hasBytes(bytes.length, offset, size))) {
        reject("Invalid 64-bit section range.");
      }
      if (size && (!hasBytes(vmSize, address - vmStart, size) || (backed && !hasBytes(fileSize, offset - fileStart, size)))) {
        reject("Section lies outside its declaring segment.");
      }
      if (linked && backed && size && (address - vmStart !== offset - fileStart || offset < 32 + bytes.readUInt32LE(20))) {
        reject("Section VM address and file offset disagree with the segment mapping.");
      }
      sections.push({ segment: declaredSegment, name, address, size, offset, flags, backed });
    }
  }
  const mapped = sections.filter((s) => s.backed && s.size);
  for (const start of ["address", "offset"] as const) {
    mapped.sort((a, b) => a[start] - b[start]);
    if (mapped.some((s, i) => i > 0 && mapped[i - 1][start] + mapped[i - 1].size > s[start])) reject("Overlapping file-backed Mach-O sections.");
  }
  return sections;
}

function readMethodSymbols(bytes: Buffer, sections: Section[], command: Command, report: Report, issues: Set<string>) {
  if (command.sizeBytes !== 24) reject("Malformed LC_SYMTAB command.");
  const sym = bytes.readUInt32LE(command.byteOffset + 8);
  const count = bytes.readUInt32LE(command.byteOffset + 12);
  const str = bytes.readUInt32LE(command.byteOffset + 16);
  const strSize = bytes.readUInt32LE(command.byteOffset + 20);
  if (!hasBytes(bytes.length, sym, count * 16) || !hasBytes(bytes.length, str, strSize)) reject("Truncated Mach-O symbol or string table.");
  if (count > symbolScanLimit) issues.add("Mach-O symbol scan limit reached.");
  for (let i = 0; i < Math.min(count, symbolScanLimit); i++) {
    const offset = sym + i * 16;
    if ((bytes[offset + 4] & 0xee) !== 0x0e) continue; // N_SECT, excluding debug records
    const section = sections[bytes[offset + 5] - 1];
    if (!section?.backed || !(section.flags & 0x80000400)) continue; // section contains instructions
    const strIndex = bytes.readUInt32LE(offset);
    const start = str + strIndex;
    if (strIndex >= strSize) { issues.add("Invalid symbol string index."); continue; }
    if ((bytes[start] !== 43 && bytes[start] !== 45) || bytes[start + 1] !== 91) continue;
    const symbol = nulLabel(bytes, start, str + strSize);
    const match = symbol && /^([+-])\[([^()[\]\s]+)(?:\(([^()[\]\s]+)\))? ([^[\]\s]+)\]$/u.exec(symbol);
    const address = safeNumber(bytes.readBigUInt64LE(offset + 8));
    if (!match || address === null || !hasBytes(section.size, address - section.address, 1)) {
      issues.add("Unresolved Objective-C method symbol."); continue;
    }
    if (report.objcMethods.length >= inventoryLimit) { issues.add("Objective-C method inventory limit reached."); break; }
    report.objcMethods.push({ dispatch: match[1] === "+" ? "class" : "instance", owner: match[2], category: match[3] ?? null,
      selector: match[4], symbol, symbolByteOffset: offset, nameByteOffset: start, implementationAddress: hex(address),
      implementationByteOffset: section.offset + address - section.address });
  }
}

export function observeNativeLanguages(bytes: Buffer): Report {
  const report: Report = { format: "macho", status: "observed", objcMethodSource: "defined-method-symbols", swiftTypes: [], swiftProtocols: [], swiftConformances: [], objcClasses: [], objcMethods: [] };
  if (!isMachO(bytes)) return { ...report, format: "unknown", status: "unrecognized", reason: "Expected Mach-O input." };
  const issues = new Set<string>();
  try {
    if (bytes.readUInt32LE(0) !== 0xfeedfacf) reject("Expected a thin, little-endian 64-bit Mach-O image.");
    const macho = observeMachO(bytes);
    if (macho.status !== "observed") reject("Invalid or incomplete Mach-O load commands.");
    const { commands, fileType } = (macho as unknown as { slices: [{ commands: Command[]; fileType: number }] }).slices[0];
    const sections = readSections(bytes, commands);
    const symtabs = commands.filter((command) => command.value === 2);
    if (symtabs.length > 1) reject("Duplicate LC_SYMTAB commands.");
    if (symtabs[0]) readMethodSymbols(bytes, sections, symtabs[0], report, issues);
    if (fileType === 2 || fileType === 6 || fileType === 8) {
      try {
        readRuntimeClasses(bytes, commands, sections, report.objcClasses, issues);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        issues.add(error.message);
      }
      if (sections.some((s) => s.name === "__objc_catlist" && s.size)) issues.add("Detached Objective-C category metadata is outside the class-list inventory.");
    }
    readSwiftDeclarations(bytes, sections, commands, fileType, report, issues);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    issues.add(error.message);
  }
  if (issues.size) return { ...report, status: "partial", reason: [...issues].join(" ") };
  return report;
}
