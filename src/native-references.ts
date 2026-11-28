import { readArtifactCapture } from "./artifact-capture.ts";
import type { observeNativeLanguages } from "./native-language.ts";
import type { NativeCodeReport } from "./native-code.ts";

type Reference = { kind: string; from: string; to: string; evidence: Record<string, unknown>; conditional?: true };
type Relocation = { entryByteOffset: number; symbolTableIndex: number; symbolIndex: number };
const file = (offset: number) => "file:" + offset;
const va = (address: string) => "va:" + address;

function coordinate(text: string) {
  if (/^va:0x[0-9a-f]{1,16}$/iu.test(text)) return va("0x" + BigInt(text.slice(3)).toString(16));
  if (/^file:(?:0|[1-9][0-9]{0,15})$/.test(text) && Number.isSafeInteger(Number(text.slice(5)))) return text;
  if (/^symbol:(?:0|[1-9][0-9]{0,9}):(?:0|[1-9][0-9]{0,9})$/.test(text)) return text;
  throw new Error("Use a coordinate such as va:0x1040, file:512, or symbol:2:3.");
}

function languageReferences(report: ReturnType<typeof observeNativeLanguages>): Reference[] {
  const refs: Reference[] = [];
  function add(kind: string, record: number, target: number, label: string) {
    refs.push({ kind, from: file(record), to: file(target), evidence: { recordByteOffset: record, targetByteOffset: target, label } });
  }
  for (const type of report.swiftTypes) {
    add("swift-type-descriptor", type.recordByteOffset, type.descriptorByteOffset, type.name);
    add("swift-type-name", type.descriptorByteOffset, type.nameByteOffset, type.name);
    if (type.fieldsByteOffset !== null) add("swift-field-descriptor", type.descriptorByteOffset, type.fieldsByteOffset, type.name);
    for (const field of type.members) add("swift-field-name", field.recordByteOffset, field.nameByteOffset, field.name);
  }
  for (const protocol of report.swiftProtocols ?? []) {
    add("swift-protocol-descriptor", protocol.recordByteOffset, protocol.descriptorByteOffset, protocol.name);
    add("swift-protocol-name", protocol.descriptorByteOffset, protocol.nameByteOffset, protocol.name);
  }
  for (const relation of report.swiftConformances ?? []) {
    refs.push({ kind: "swift-conformance", from: file(relation.typeDescriptorByteOffset), to: file(relation.protocolDescriptorByteOffset),
      evidence: { ...relation, protocolPointerByteOffset: relation.descriptorByteOffset, typePointerByteOffset: relation.descriptorByteOffset + 4 },
      ...(relation.conditionalRequirementCount ? { conditional: true as const } : {}) });
  }
  for (const owner of report.objcClasses) {
    add("objc-class-descriptor", owner.classListByteOffset, owner.descriptorByteOffset, owner.name);
    add("objc-class-readonly-data", owner.descriptorByteOffset, owner.readOnlyDataByteOffset, owner.name);
    add("objc-class-name", owner.readOnlyDataByteOffset, owner.nameByteOffset, owner.name);
    if (owner.superclassStatus === "local" && owner.superclassReference) {
      const { pointerByteOffset, targetByteOffset } = owner.superclassReference;
      refs.push({ kind: "objc-superclass", from: file(owner.descriptorByteOffset), to: file(targetByteOffset),
        evidence: { recordByteOffset: owner.descriptorByteOffset, pointerByteOffset, targetByteOffset, label: owner.superclass } });
    }
    for (const method of owner.methods) {
      add("objc-method-selector", method.recordByteOffset, method.nameByteOffset, method.selector);
      add("objc-method-encoding", method.recordByteOffset, method.typeEncodingByteOffset, method.typeEncoding);
      add("objc-method-implementation", method.recordByteOffset, method.implementationByteOffset, method.selector);
    }
  }
  for (const method of report.objcMethods) {
    add("objc-symbol-name", method.symbolByteOffset, method.nameByteOffset, method.symbol);
    add("objc-symbol-implementation", method.symbolByteOffset, method.implementationByteOffset, method.symbol);
  }
  return refs;
}

export async function readNativeReferences(directory: string, direction?: string, point?: string) {
  if (direction !== undefined && direction !== "from" && direction !== "to") throw new Error("Choose from or to.");
  if ((direction === undefined) !== (point === undefined)) throw new Error("Choose both a direction and a coordinate.");
  const key = point === undefined ? undefined : coordinate(point);
  const { evidence, capture } = await readArtifactCapture(directory);
  const observation = evidence.observation;
  if (!observation || typeof observation !== "object" || !("status" in observation)) throw new Error("Invalid native observation.");
  let refs: Reference[] = [];
  let unresolvedCallSites: number | null = null;
  switch (capture.capability) {
    case "inspect-native-code": {
      const report = observation as NativeCodeReport;
      unresolvedCallSites = 0;
      for (const call of report.calls) {
        if (call.targetAddress === null) { unresolvedCallSites++; continue; }
        refs.push({ kind: "call", from: va(call.site), to: va(call.targetAddress), evidence: call });
      }
      // Older captures contain only call sites.
      for (const row of report.references ?? []) {
        refs.push({ kind: row.kind, from: va(row.site), to: va(row.targetAddress), evidence: row, ...(row.via ? { conditional: true as const } : {}) });
      }
      break;
    }
    case "inspect-native-languages":
      refs = languageReferences(observation as ReturnType<typeof observeNativeLanguages>);
      break;
    case "inspect-elf-symbols":
      for (const row of (observation as { references?: Relocation[] }).references ?? []) {
        refs.push({ kind: "elf-relocation", from: file(row.entryByteOffset), to: `symbol:${row.symbolTableIndex}:${row.symbolIndex}`, evidence: row });
      }
      break;
    default:
      throw new Error("Choose a native code, language metadata, or ELF symbols capture.");
  }
  const references = direction === "from" || direction === "to" ? refs.filter(row => row[direction] === key) : refs;
  return { evidenceId: capture.evidenceId, capability: capture.capability, captureStatus: observation.status,
    direction: direction ?? null, coordinate: key ?? null, unresolvedCallSites, references };
}
