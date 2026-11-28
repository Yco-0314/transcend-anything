// Objective-C 2.0 class_t, class_ro_t and absolute / relative method lists.
// https://github.com/apple-oss-distributions/objc4/blob/main/runtime/objc-runtime-new.h
import { hasBytes, hex, inventoryLimit, nulLabel } from "./artifact-format.ts";
import { imagePointerReader, type NativeCommand, type NativeSection } from "./native-language-pointers.ts";

type RuntimeMethod = { dispatch: "instance" | "class"; selector: string; typeEncoding: string; nameByteOffset: number;
  typeEncodingByteOffset: number; recordByteOffset: number; implementationAddress: string; implementationByteOffset: number };
export type ObjcClass = { name: string; nameByteOffset: number; classListByteOffset: number; descriptorByteOffset: number;
  readOnlyDataByteOffset: number; superclassStatus: "root" | "local" | "unresolved"; superclass: string | null;
  superclassReference?: { pointerByteOffset: number; targetByteOffset: number }; methods: RuntimeMethod[] };

function discardCyclicSuperclasses(classes: ObjcClass[], issues: Set<string>) {
  const byOffset = new Map(classes.map(c => [c.descriptorByteOffset, c]));
  const finished = new Set<number>();
  const cyclic = new Set<number>();
  for (const start of classes) {
    if (finished.has(start.descriptorByteOffset)) continue;
    const path = new Set<number>();
    let offset: number | undefined = start.descriptorByteOffset;
    while (offset !== undefined && !finished.has(offset)) {
      if (path.has(offset)) {
        let onCycle = false;
        for (const step of path) {
          if (step === offset) onCycle = true;
          if (onCycle) cyclic.add(step);
        }
        break;
      }
      path.add(offset);
      offset = byOffset.get(offset)?.superclassReference?.targetByteOffset;
    }
    for (const step of path) finished.add(step);
  }
  if (!cyclic.size) return;
  issues.add("Cyclic Objective-C superclass records.");
  for (const c of classes) {
    if (!cyclic.has(c.descriptorByteOffset)) continue;
    c.superclassStatus = "unresolved";
    c.superclass = null;
    delete c.superclassReference;
  }
}

export function readRuntimeClasses(bytes: Buffer, commands: NativeCommand[], sections: NativeSection[], out: ObjcClass[], issues: Set<string>) {
  const lists = sections.filter((s) => s.name === "__objc_classlist" && s.size);
  if (!lists.length) return;
  const pointer = imagePointerReader(bytes, commands);
  function locate(address: number, size: number, names?: string[]) {
    const section = sections.find((s) => s.backed && hasBytes(s.size, address - s.address, size));
    if (!section || (names && !names.includes(section.name))) throw new Error("Objective-C reference does not resolve to the expected section.");
    return { offset: section.offset + address - section.address, section };
  }
  function readString(address: number, names: string[]) {
    const loc = locate(address, 1, names);
    const text = nulLabel(bytes, loc.offset, loc.section.offset + loc.section.size);
    if (!text) throw new Error("Unresolved Objective-C declaration string.");
    return { text, offset: loc.offset };
  }
  let methodCount = 0;
  function readMethods(address: number, dispatch: RuntimeMethod["dispatch"]): RuntimeMethod[] {
    const methods: RuntimeMethod[] = [];
    if (!address) return methods;
    const list = locate(address, 8, ["__objc_methlist", "__objc_const", "__objc_data"]);
    const layout = bytes.readUInt32LE(list.offset);
    const count = bytes.readUInt32LE(list.offset + 4);
    // The linker can place a class's merged category methods alongside class descriptors.
    if (list.section.name === "__objc_data" &&
        (list.section.segment !== "__DATA" || address % 8 !== 0 || layout !== 24 || count === 0)) {
      throw new Error("Invalid absolute Objective-C method list in class data.");
    }
    const relative = !!(layout & 0x80000000);
    const direct = !!(layout & 0x40000000);
    const stride = relative ? 12 : 24;
    if ((layout & 0x3ffffffc) !== stride || count > inventoryLimit - methodCount ||
      !hasBytes(list.section.size, list.offset + 8 - list.section.offset, count * stride)) throw new Error("Invalid or unsupported Objective-C method list.");
    methodCount += count;
    for (let j = 0; j < count; j++) {
      const at = list.offset + 8 + j * stride;
      const rowAddress = address + 8 + j * stride;
      let selector = relative ? rowAddress + bytes.readInt32LE(at) : pointer(at);
      if (relative && !direct) selector = pointer(locate(selector, 8, ["__objc_selrefs"]).offset);
      const name = readString(selector, ["__objc_methname", "__cstring"]);
      const type = readString(relative ? rowAddress + 4 + bytes.readInt32LE(at + 4) : pointer(at + 8), ["__objc_methtype", "__cstring"]);
      const imp = relative ? rowAddress + 8 + bytes.readInt32LE(at + 8) : pointer(at + 16);
      const implementation = locate(imp, 1);
      if (!(implementation.section.flags & 0x80000400)) throw new Error("Objective-C implementation is outside a code section.");
      methods.push({ dispatch, selector: name.text, typeEncoding: type.text, nameByteOffset: name.offset, typeEncodingByteOffset: type.offset,
        recordByteOffset: at, implementationAddress: hex(imp), implementationByteOffset: implementation.offset });
    }
    return methods;
  }
  function classRecord(address: number, meta: boolean) {
    const c = locate(address, 40, ["__objc_data", "__data"]);
    const bits = pointer(c.offset + 32);
    const ro = locate(bits - bits % 8, 40, ["__objc_const", "__const"]);
    if (!!(bytes.readUInt32LE(ro.offset) & 1) !== meta) throw new Error("Objective-C class and metaclass flags disagree.");
    const name = readString(pointer(ro.offset + 24), ["__objc_classname", "__cstring"]);
    return { descriptor: c.offset, ro: ro.offset, name, list: pointer(ro.offset + 32) };
  }
  let visited = 0;
  classLists: for (const list of lists) {
    if (!["__DATA", "__DATA_CONST", "__DATA_DIRTY", "__AUTH", "__AUTH_CONST"].includes(list.segment) || !list.backed || list.size % 8) { issues.add("Invalid Objective-C class list."); continue; }
    for (let i = 0; i < list.size; i += 8) {
      if (++visited > inventoryLimit) { issues.add("Objective-C class inventory limit reached."); break classLists; }
      const at = list.offset + i;
      try {
        const c = classRecord(pointer(at), false);
        const meta = classRecord(pointer(c.descriptor), true);
        if (meta.name.text !== c.name.text) throw new Error("Objective-C class and metaclass names disagree.");
        const methods = [...readMethods(c.list, "instance"), ...readMethods(meta.list, "class")];
        out.push({ name: c.name.text, nameByteOffset: c.name.offset, classListByteOffset: at, descriptorByteOffset: c.descriptor,
          readOnlyDataByteOffset: c.ro, superclass: null, superclassStatus: "unresolved", methods });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        issues.add(error.message);
      }
    }
  }
  const names = new Map(out.map((c) => [c.descriptorByteOffset, c.name]));
  for (const c of out) {
    const superclassSlot = c.descriptorByteOffset + 8;
    if ((bytes.readUInt32LE(c.readOnlyDataByteOffset) & 2) && bytes.readBigUInt64LE(superclassSlot) === 0n) {
      c.superclassStatus = "root";
      continue;
    }
    try {
      const parent = locate(pointer(superclassSlot), 40, ["__objc_data", "__data"]);
      const name = names.get(parent.offset);
      if (!name) throw new Error("Superclass is outside the class inventory.");
      c.superclassStatus = "local";
      c.superclass = name;
      c.superclassReference = { pointerByteOffset: superclassSlot, targetByteOffset: parent.offset };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      issues.add("Some Objective-C superclasses could not be resolved within this image.");
    }
  }
  discardCyclicSuperclasses(out, issues);
}
