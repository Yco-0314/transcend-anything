// Swift ABI declaration and field records.
// https://github.com/swiftlang/swift/blob/swift-6.3-RELEASE/include/swift/ABI/MetadataRef.h
// https://github.com/swiftlang/swift/blob/swift-6.3-RELEASE/include/swift/ABI/Metadata.h
// https://github.com/swiftlang/swift/blob/swift-6.3-RELEASE/include/swift/ABI/MetadataValues.h
import { hasBytes, inventoryLimit, nulLabel } from "./artifact-format.ts";
import { imagePointerReader, type NativeSection as Section, type NativeCommand as Command } from "./native-language-pointers.ts";

function reject(message: string): never { throw new Error(message); }

type SwiftMember = { name: string; kind: "case" | "let" | "var"; recordByteOffset: number; nameByteOffset: number };
type SwiftType = { name: string; kind: "class" | "struct" | "enum"; recordByteOffset: number; descriptorByteOffset: number;
  nameByteOffset: number; fieldsByteOffset: number | null; members: SwiftMember[] };

type Location = { section: Section; offset: number };

function relativeTarget(bytes: Buffer, sections: Section[], base: Location, field: number, minimumSize: number, tagMask = 0): Location {
  const relative = base.offset + field - base.section.offset;
  if (!hasBytes(base.section.size, relative, 4)) reject("Truncated Swift relative reference.");
  const delta = bytes.readInt32LE(base.offset + field) & ~tagMask;
  if (!delta) reject("Null Swift relative reference.");
  const address = base.section.address + relative + delta;
  const section = sections.find((s) => s.backed && hasBytes(s.size, address - s.address, minimumSize));
  if (!section) reject("Swift relative reference does not resolve to a file-backed section.");
  return { section, offset: section.offset + address - section.address };
}

function nameAt(bytes: Buffer, location: Location) {
  const value = nulLabel(bytes, location.offset, location.section.offset + location.section.size);
  if (!value) reject("Missing or oversized Swift declaration name.");
  return value;
}

function readSwiftType(bytes: Buffer, sections: Section[], record: Location, budget: { members: number }): SwiftType {
  if (bytes.readInt32LE(record.offset) & 3) reject("Indirect or unaligned Swift type entry is unsupported.");
  const descriptor = relativeTarget(bytes, sections, record, 0, 20);
  const tag = bytes.readUInt32LE(descriptor.offset) & 31;
  const kind = tag === 16 ? "class" : tag === 17 ? "struct" : tag === 18 ? "enum" : reject("Unsupported Swift context descriptor.");
  const name = relativeTarget(bytes, sections, descriptor, 8, 1);
  const type: SwiftType = { name: nameAt(bytes, name), kind, nameByteOffset: name.offset, recordByteOffset: record.offset,
    descriptorByteOffset: descriptor.offset, fieldsByteOffset: null, members: [] };
  if (!bytes.readInt32LE(descriptor.offset + 16)) return type;
  const fields = relativeTarget(bytes, sections, descriptor, 16, 16);
  if (fields.section.name !== "__swift5_fieldmd") reject("Swift field descriptor is outside the reflection field section.");
  type.fieldsByteOffset = fields.offset;
  const stride = bytes.readUInt16LE(fields.offset + 10);
  const count = bytes.readUInt32LE(fields.offset + 12);
  if (stride < 12 || count > budget.members || !hasBytes(fields.section.size, fields.offset + 16 - fields.section.offset, count * stride)) {
    reject("Invalid or oversized Swift field records.");
  }
  budget.members -= count;
  for (let i = 0; i < count; i++) {
    const offset = fields.offset + 16 + i * stride;
    const fieldName = relativeTarget(bytes, sections, { section: fields.section, offset }, 8, 1);
    const memberKind = kind === "enum" ? "case" : bytes.readUInt32LE(offset) & 2 ? "var" : "let";
    type.members.push({ name: nameAt(bytes, fieldName), kind: memberKind, recordByteOffset: offset, nameByteOffset: fieldName.offset });
  }
  return type;
}

type SwiftProtocol = { name: string; recordByteOffset: number; descriptorByteOffset: number; nameByteOffset: number };
type SwiftConformance = { typeName: string; protocolName: string; recordByteOffset: number; descriptorByteOffset: number;
  protocolDescriptorByteOffset: number; protocolIndirectSlotByteOffset?: number; typeDescriptorByteOffset: number; conditionalRequirementCount: number };
export type SwiftDeclarations = { swiftTypes: SwiftType[]; swiftProtocols: SwiftProtocol[]; swiftConformances: SwiftConformance[] };

function readTable<T extends { descriptorByteOffset: number }>(sections: Section[], linked: boolean, table: string, read: (record: Location) => T,
  output: T[], issues: Set<string>) {
  let visited = 0;
  const seen = new Set<number>();
  for (const section of sections.filter(s => s.name === table)) {
    if (!linked || !section.backed || section.segment !== "__TEXT" || section.address % 4 !== 0) {
      issues.add("Swift declaration tables require aligned, linked, file-backed metadata.");
      continue;
    }
    if (section.size % 4) issues.add("Truncated Swift declaration table entry.");
    for (let pos = 0; pos + 4 <= section.size; pos += 4) {
      if (++visited > inventoryLimit) { issues.add("Swift declaration inventory limit reached."); return; }
      try {
        const item = read({ section, offset: section.offset + pos });
        if (seen.has(item.descriptorByteOffset)) reject("Repeated Swift declaration descriptor.");
        seen.add(item.descriptorByteOffset);
        output.push(item);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        issues.add(error.message);
      }
    }
  }
}

function declarationRecord(bytes: Buffer, sections: Section[], record: Location, size: number) {
  if (bytes.readInt32LE(record.offset) & 3) reject("Unsupported indirect or unaligned Swift declaration record.");
  const target = relativeTarget(bytes, sections, record, 0, size);
  if (target.section.segment !== "__TEXT" || !["__const", "__constg_swiftt"].includes(target.section.name)) {
    reject("Swift declaration descriptor is outside supported constant metadata.");
  }
  return target;
}

function readProtocol(bytes: Buffer, sections: Section[], record: Location): SwiftProtocol {
  const descriptor = declarationRecord(bytes, sections, record, 24);
  const at = descriptor.offset;
  const flags = bytes.readUInt32LE(at);
  if ((flags & 31) !== 3 || ((flags >>> 8) & 255) !== 0) reject("Unsupported Swift protocol descriptor.");
  const signature = bytes.readUInt32LE(at + 12);
  const requirements = bytes.readUInt32LE(at + 16);
  if (!hasBytes(descriptor.section.size, at - descriptor.section.offset + 24, signature * 12 + requirements * 8)) {
    reject("Swift protocol requirements extend past their metadata section.");
  }
  const name = relativeTarget(bytes, sections, descriptor, 8, 1);
  return { name: nameAt(bytes, name), recordByteOffset: record.offset, descriptorByteOffset: at, nameByteOffset: name.offset };
}

// Only a chained rebase identifies a supported indirect Swift protocol slot.
function localProtocolRebase(bytes: Buffer, commands: Command[], sections: Section[]) {
  let pointer: ReturnType<typeof imagePointerReader> | null | undefined;
  return (slot: Location): number => {
    if (slot.section.segment !== "__DATA_CONST" || !["__const", "__got"].includes(slot.section.name) ||
        (slot.section.address + slot.offset - slot.section.offset) % 8) reject("Unsupported indirect Swift protocol slot.");
    try {
      if (pointer === undefined) {
        pointer = null;
        if (commands.some(c => c.value === 0x80000034)) pointer = imagePointerReader(bytes, commands);
      }
      const address = pointer?.(slot.offset);
      if (address) {
        const target = sections.find(s => s.backed && hasBytes(s.size, address - s.address, 24));
        if (target) return target.offset + address - target.address;
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
    }
    return reject("Indirect or external Swift protocol slot has no verified local rebase.");
  };
}

// Swift ABI Metadata.h: ProtocolConformanceDescriptor names a protocol, type,
// witness pattern and flags. Endpoint identities come from the two local inventories.
function readConformance(bytes: Buffer, sections: Section[], record: Location, types: Map<number, SwiftType>,
  protocols: Map<number, SwiftProtocol>, rebase: (slot: Location) => number, issues: Set<string>): SwiftConformance {
  const descriptor = declarationRecord(bytes, sections, record, 16);
  const at = descriptor.offset;
  const flags = bytes.readUInt32LE(at + 12);
  const protocolTag = bytes.readInt32LE(at) & 3;
  if ((protocolTag & 2) || (flags & 0x38)) reject("Indirect or external Swift conformance endpoint is unresolved.");
  const slot = protocolTag === 1 ? relativeTarget(bytes, sections, descriptor, 0, 8, 1) : null;
  const protocol = protocols.get(slot ? rebase(slot) : relativeTarget(bytes, sections, descriptor, 0, 24).offset);
  // Accept directly referenced nominal types, conditional requirement records and
  // an optional generic witness table. Other flags can change the conformance meaning.
  if ((flags & ~0x2ff00) || (bytes.readInt32LE(at + 4) & 3)) reject("Unsupported Swift conformance flags or type reference.");
  const conditionalRequirementCount = (flags >>> 8) & 255;
  const trailingSize = conditionalRequirementCount * 12 + ((flags & 0x20000) ? 12 : 0);
  if (!hasBytes(descriptor.section.size, at - descriptor.section.offset + 16, trailingSize)) {
    reject("Swift conformance trailing records extend past their metadata section.");
  }
  const type = types.get(relativeTarget(bytes, sections, descriptor, 4, 20).offset);
  if (!protocol || !type) reject("Swift conformance endpoints are missing from the local declaration inventories.");
  if (conditionalRequirementCount) issues.add("Swift conditional conformance requirements have not been evaluated.");
  return { typeName: type.name, protocolName: protocol.name, recordByteOffset: record.offset, descriptorByteOffset: at,
    typeDescriptorByteOffset: type.descriptorByteOffset, protocolDescriptorByteOffset: protocol.descriptorByteOffset,
    ...(slot ? { protocolIndirectSlotByteOffset: slot.offset } : {}), conditionalRequirementCount };
}

export function readSwiftDeclarations(bytes: Buffer, sections: Section[], commands: Command[], fileType: number, out: SwiftDeclarations, issues: Set<string>) {
  const linked = [2, 6, 8].includes(fileType);
  const budget = { members: inventoryLimit };
  readTable(sections, linked, "__swift5_types", r => readSwiftType(bytes, sections, r, budget), out.swiftTypes, issues);
  readTable(sections, linked, "__swift5_protos", r => readProtocol(bytes, sections, r), out.swiftProtocols, issues);
  const types = new Map(out.swiftTypes.map(t => [t.descriptorByteOffset, t]));
  const protocols = new Map(out.swiftProtocols.map(p => [p.descriptorByteOffset, p]));
  const rebase = localProtocolRebase(bytes, commands, sections);
  readTable(sections, linked, "__swift5_proto", r => readConformance(bytes, sections, r, types, protocols, rebase, issues), out.swiftConformances, issues);
}
