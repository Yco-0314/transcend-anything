import { observed, partial, unrecognized } from "./artifact-format.ts";

// Linux MODULE_INFO and the kmod field convention for the .modinfo section.
// https://github.com/torvalds/linux/blob/master/include/linux/moduleparam.h
// https://github.com/kmod-project/kmod/blob/master/man/modinfo.8.scd
const format = "linux-module";
const sectionByteLimit = 4 * 1024 * 1024;
const recordByteLimit = 16 * 1024;
const recordLimit = 16_384;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const sectionName = Buffer.from(".modinfo\0");

// Other section names can be arbitrary bytes and never enter the metadata output.
export function classifyModuleSection(names: Buffer, offset: number): string | null {
  if (offset >= names.length) return null;
  return names.subarray(offset, offset + sectionName.length).equals(sectionName) ? ".modinfo" : "";
}

type ModuleEntry = { key: string; value: string; byteOffset: number; sizeBytes: number };
type Section = { name: string | null; index: number; flags: string | number; type: number;
  validFileRange: boolean; byteOffset: number | null; sizeBytes: number | null };

function readEntries(bytes: Buffer, start: number, size: number, errors: Set<string>) {
  const entries: ModuleEntry[] = [];
  const contents = bytes.subarray(start, start + Math.min(size, sectionByteLimit));
  if (contents.length < size) errors.add("Module metadata section byte limit reached.");
  let records = 0;
  for (let at = 0; at < contents.length;) {
    if (contents[at] === 0) {
      at++;
      continue;
    }
    if (++records > recordLimit) {
      errors.add("Module metadata record limit reached.");
      break;
    }
    const end = contents.indexOf(0, at);
    if (end === -1) {
      if (contents.length === size) errors.add("Unterminated module metadata record.");
      break;
    }
    if (end - at > recordByteLimit) {
      errors.add("Module metadata record byte limit reached.");
    } else {
      const record = contents.subarray(at, end);
      const separator = record.indexOf(0x3d);
      if (separator <= 0) {
        errors.add("Module metadata record lacks a nonempty key and separator.");
      } else {
        try {
          const key = utf8.decode(record.subarray(0, separator));
          const value = utf8.decode(record.subarray(separator + 1));
          entries.push({ key, value, byteOffset: start + at, sizeBytes: end - at + 1 });
        } catch {
          errors.add("Module metadata record contains invalid UTF-8.");
        }
      }
    }
    at = end + 1;
  }
  return entries;
}

export function observeLinuxModuleSections(bytes: Buffer, elf: Record<string, unknown>, sections: Section[],
  directoryComplete: boolean, headerSize: number, tableStart: number, tableSize: number, errors: Set<string>) {
  const matches = sections.filter((s) => s.name === ".modinfo");
  if (directoryComplete && matches.length === 0 && !errors.size) {
    return unrecognized("No .modinfo section declared by the relocatable ELF.", elf);
  }
  const empty = { ...elf, section: null, entries: [] };
  if (!directoryComplete || matches.length !== 1) {
    if (!directoryComplete) errors.add("ELF section names or directory unavailable.");
    if (matches.length > 1) errors.add("Multiple ELF sections named .modinfo.");
    return partial(format, [...errors].join(" "), empty);
  }
  const module = matches[0];
  const { byteOffset, sizeBytes } = module;
  const section = { index: module.index, byteOffset, sizeBytes };
  if (module.type !== 1 || !module.validFileRange || byteOffset === null || sizeBytes === null
    || (BigInt(module.flags) & 0x800n) !== 0n) {
    return partial(format, "Expected file-backed uncompressed .modinfo section data.", { ...empty, section });
  }
  const overlaps = (offset: number, size: number) => sizeBytes > 0 && size > 0
    && byteOffset < offset + size && offset < byteOffset + sizeBytes;
  if (overlaps(0, headerSize) || overlaps(tableStart, tableSize) || sections.some((other) =>
    other.index !== module.index && other.validFileRange && other.byteOffset !== null && other.sizeBytes !== null
    && overlaps(other.byteOffset, other.sizeBytes))) {
    return partial(format, "Module metadata overlaps other ELF data.", { ...empty, section });
  }
  const entries = readEntries(bytes, byteOffset, sizeBytes, errors);
  const fields = { ...elf, section, entries };
  return errors.size ? partial(format, [...errors].join(" "), fields) : observed(format, fields);
}
