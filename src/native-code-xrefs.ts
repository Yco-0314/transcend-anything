import { hex } from "./artifact-format.ts";
import type { NativeFunction, NativeInstruction } from "./native-code.ts";
import { armRegisterEffect, x86RegisterEffect } from "./native-code-xref-registers.ts";

type Site = { site: string; byteOffset: number; sizeBytes: number };
type RefKind = "branch" | "pc-relative-data" | "pc-relative-address" | "pc-relative-page";
export type NativeReference = { kind: RefKind; caller: string; callerAddress: string; section: string; site: string;
  byteOffset: number; sizeBytes: number; targetAddress: string; via?: Site; through?: Site[] };

type Relative = { kind: RefKind; target: bigint };

function x86Reference(i: NativeInstruction, pc: bigint): Relative | null {
  const next = pc + BigInt(i.sizeBytes);
  const raw = Buffer.from(i.bytes, "hex");
  if (/^(?:j\w+|loop\w*)$/.test(i.mnemonic)) {
    const short = raw.at(-2) ?? -1, near = raw.at(-5) ?? -1;
    if (short === 0xeb || (short >= 0x70 && short <= 0x7f) || (short >= 0xe0 && short <= 0xe3)) {
      // Near jumps can also contain a byte in the short-opcode range. LLVM's
      // immediate provides an independent check on the proposed displacement.
      const target = next + BigInt(raw.readInt8(raw.length - 1));
      if (branchOperand(i, target)) return { kind: "branch", target };
    }
    if (near === 0xe9 || (raw.at(-6) === 0x0f && near >= 0x80 && near <= 0x8f)) {
      const target = next + BigInt(raw.readInt32LE(raw.length - 4));
      if (branchOperand(i, target)) return { kind: "branch", target };
    }
  }
  const operand = i.operands.split(/[<#]/, 1)[0];
  if (/%[cdefgs]s:/.test(operand) || i.mnemonic.startsWith("nop")) return null;
  const rip = /(?:^|[*,\s])(-?)(0x[0-9a-f]+|\d+)?\(%rip\)/i.exec(operand);
  if (!rip) return null;
  const offset = BigInt(rip[2] ?? 0) * (rip[1] ? -1n : 1n);
  return { kind: i.mnemonic.startsWith("lea") ? "pc-relative-address" : "pc-relative-data", target: next + offset };
}

function branchOperand(i: NativeInstruction, target: bigint): boolean {
  const literal = /^(0x[\da-f]+)(?:\s|$)/i.exec(i.operands);
  return literal !== null && BigInt(literal[1]) === BigInt.asUintN(64, target);
}

function armBranch(word: number, pc: bigint, mnemonic: string): Relative | null {
  let delta: bigint;
  if (mnemonic === "b" && word >>> 26 === 5) delta = BigInt.asIntN(26, BigInt(word & 0x03ffffff));
  else if (/^(?:b\..+|cbn?z)$/.test(mnemonic) &&
      ((word & 0xff000010) === 0x54000000 || (word & 0x7e000000) === 0x34000000)) {
    delta = BigInt.asIntN(19, BigInt((word >>> 5) & 0x7ffff));
  } else if (/^tbn?z$/.test(mnemonic) && (word & 0x7e000000) === 0x36000000) {
    delta = BigInt.asIntN(14, BigInt((word >>> 5) & 0x3fff));
  } else return null;
  return { kind: "branch", target: pc + (delta << 2n) };
}

function armRelative(i: NativeInstruction, word: number, pc: bigint): Relative | null {
  if ((i.mnemonic === "adr" || i.mnemonic === "adrp") && (word & 0x1f000000) === 0x10000000) {
    const imm = (((word >>> 5) & 0x7ffff) << 2) | ((word >>> 29) & 3);
    const offset = BigInt.asIntN(21, BigInt(imm));
    return i.mnemonic === "adrp" ? { kind: "pc-relative-page", target: (pc & ~4095n) + (offset << 12n) }
      : { kind: "pc-relative-address", target: pc + offset };
  }
  // Load literal computes its address from this instruction, without a base register.
  if (/^(?:ldr|ldrsw|prfm)$/.test(i.mnemonic) && (word & 0x3b000000) === 0x18000000) {
    const delta = BigInt.asIntN(19, BigInt((word >>> 5) & 0x7ffff));
    return { kind: "pc-relative-data", target: pc + (delta << 2n) };
  }
  return armBranch(word, pc, i.mnemonic);
}

// Keep no more than eight intervening instructions in a derivation. Each
// input and output location can be checked against the original snapshot.
const maxIntervening = 8;
type Origin = { target: bigint; index: number };
const site = (i: NativeInstruction): Site => ({ site: i.address, byteOffset: i.byteOffset, sizeBytes: i.sizeBytes });

function explicitReference(i: NativeInstruction, architecture: "arm64" | "x86_64"): Relative | null {
  const pc = BigInt(i.address);
  if (architecture === "x86_64") return x86Reference(i, pc);
  return i.sizeBytes === 4 ? armRelative(i, Buffer.from(i.bytes, "hex").readUInt32LE(), pc) : null;
}

export function codeReferences(functions: NativeFunction[], architecture: "arm64" | "x86_64"): NativeReference[] {
  const refs: NativeReference[] = [];
  const entries = new Set<string>();
  const explicit = functions.map(fn => fn.instructions.map(i => {
    const ref = explicitReference(i, architecture);
    if (ref?.kind === "branch") entries.add(hex(BigInt.asUintN(64, ref.target)));
    if (/^(?:callq?|bl)$/.test(i.mnemonic)) {
      const target = /^(0x[0-9a-f]+)(?:\s|$)/i.exec(i.operands);
      if (target) entries.add(hex(BigInt(target[1])));
    }
    return ref;
  }));

  for (const [f, fn] of functions.entries()) {
    const registers = new Map<number, Origin>();
    for (const [index, i] of fn.instructions.entries()) {
      const pc = BigInt(i.address);
      const raw = Buffer.from(i.bytes, "hex");
      const previous = fn.instructions[index - 1];
      if (entries.has(i.address) || (previous && (BigInt(previous.address) + BigInt(previous.sizeBytes) !== pc ||
          previous.byteOffset + previous.sizeBytes !== i.byteOffset))) registers.clear();
      const decoded = raw.length === i.sizeBytes && /^[a-z]/i.test(i.mnemonic);
      const effect = !decoded ? undefined : architecture === "arm64"
        ? (raw.length === 4 ? armRegisterEffect(i, raw.readUInt32LE()) : undefined) : x86RegisterEffect(i, raw);
      let reference = explicit[f][index];
      let origin: Origin | undefined;
      if (effect?.use && !reference) {
        const value = registers.get(effect.use.base);
        if (value && index - value.index - 1 <= maxIntervening) {
          origin = value;
          reference = { kind: effect.use.addressOnly ? "pc-relative-address" : "pc-relative-data",
            target: value.target + effect.use.displacement };
        }
      }
      if (reference) {
        const row: NativeReference = { kind: reference.kind, caller: fn.name, callerAddress: fn.address, section: fn.section,
          ...site(i), targetAddress: hex(BigInt.asUintN(64, reference.target)) };
        if (origin) {
          row.via = site(fn.instructions[origin.index]);
          if (origin.index + 1 < index) row.through = fn.instructions.slice(origin.index + 1, index).map(site);
        }
        refs.push(row);
      }
      if (!effect) { registers.clear(); continue; }
      // Take the source before killing the destination, including self-copies.
      const copied = effect.copyFrom === undefined ? undefined : registers.get(effect.copyFrom);
      if (effect.write !== undefined) registers.delete(effect.write);
      if (effect.pcDestination !== undefined && reference) {
        // Check the independent x86 displacement before propagating a textual LEA.
        if (architecture === "x86_64" && pc + BigInt(i.sizeBytes) + BigInt(raw.readInt32LE(raw.length - 4)) !== reference.target) continue;
        registers.set(effect.pcDestination, { target: reference.target, index });
      } else if (copied && effect.write !== undefined) {
        registers.set(effect.write, copied);
      } else if (origin && effect.use.addressOnly && effect.write !== undefined && effect.write !== 31) {
        registers.set(effect.write, { target: reference.target, index: origin.index });
      }
    }
  }
  return refs;
}
