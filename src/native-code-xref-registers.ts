// Local effects of selected integer instructions. An unknown effect ends the
// chain. Register numbers refer to full architectural registers, including all
// narrower aliases, and an absent write means no tracked register is modified.
import type { NativeInstruction } from "./native-code.ts";

export type RegisterEffect = {
  write?: number;
  pcDestination?: number;
  copyFrom?: number;
  use?: { base: number; displacement: bigint; addressOnly: boolean };
};

// LLVM uses destination-first operands on ARM and AT&T source-first operands
// on x86. Match the two decoded names before propagating a register value.
function operandsMatch(operands: string, first: string, second: string): boolean {
  const fields = operands.split(",");
  return fields.length === 2 && fields[0].trim() === first && fields[1].trim() === second;
}

export function armRegisterEffect(i: NativeInstruction, word: number): RegisterEffect | undefined {
  const rd = word & 31, rn = (word >>> 5) & 31;
  if (i.mnemonic === "nop" && word === 0xd503201f) return {};
  if ((i.mnemonic === "adr" || i.mnemonic === "adrp") && (word & 0x1f000000) === 0x10000000 && rd !== 31) {
    return { write: rd, pcDestination: rd };
  }
  // ADD/SUB immediate (32- or 64-bit). A 32-bit write clears the upper bits.
  if ((word & 0x1f800000) === 0x11000000) {
    if (i.mnemonic === "add" && (word >>> 23) === 0x122 && rn !== 31) {
      return { write: rd, use: { base: rn, addressOnly: true,
        displacement: BigInt((word >>> 10) & 4095) << BigInt((word & 0x400000) ? 12 : 0) } };
    }
    return { write: rd };
  }
  // MOV Xd, Xm is ORR Xd, XZR, Xm with a zero shift.
  if (((word & 0xffe0ffe0) >>> 0) === 0xaa0003e0) {
    const source = (word >>> 16) & 31;
    if (i.mnemonic === "mov" && rd !== 31 && source !== 31 &&
        operandsMatch(i.operands, "x" + rd, "x" + source)) return { write: rd, copyFrom: source };
    return { write: rd };
  }
  // Add/sub shifted register, logical shifted register, move-wide immediate.
  if ((word & 0x1f200000) === 0x0b000000 || (word & 0x1f000000) === 0x0a000000 ||
      (word & 0x1f800000) === 0x12800000) return { write: rd };
  // Single general-purpose load/store with unsigned scaled offset, no writeback.
  if ((word & 0x3f000000) === 0x39000000 && /^(?:ldr|str)(?:b|h|sb|sh|sw)?$/.test(i.mnemonic)) {
    const use = { base: rn, addressOnly: false, displacement: BigInt((word >>> 10) & 4095) << BigInt(word >>> 30) };
    return i.mnemonic.startsWith("str") ? { use } : { write: rd, use };
  }
}

const x86FullRegisters = ["%rax", "%rcx", "%rdx", "%rbx", "%rsp", "%rbp", "%rsi", "%rdi",
  "%r8", "%r9", "%r10", "%r11", "%r12", "%r13", "%r14", "%r15"];

export function x86RegisterEffect(i: NativeInstruction, raw: Buffer): RegisterEffect | undefined {
  let p = 0;
  const word16 = raw[p] === 0x66;
  if (word16) p++;
  const rex = (raw[p] & 0xf0) === 0x40 ? raw[p++] : 0;
  const op = raw[p++];
  // 90 with REX.B selects an exchange with r8. Other NOP encodings
  // with unclear effects are treated conservatively.
  if (op === 0x90 && !(rex & 1) && p === raw.length && i.mnemonic.startsWith("nop")) return {};
  if (op === 0x0f && raw[p] === 0x1f && (raw[p+1] & 0x38) === 0 && i.mnemonic.startsWith("nop")) return {};
  if (p >= raw.length) return;
  const modrm = raw[p++], mode = modrm >>> 6;
  const group = (modrm >>> 3) & 7, rm = modrm & 7;
  const reg = group | ((rex & 4) << 1), base = rm | ((rex & 1) << 3);
  // Without a REX prefix register bytes 4..7 mean AH, CH, DH, BH.
  const byteReg = (n: number) => !rex && n >= 4 ? n - 4 : n;
  if (mode === 3) {
    if (p === raw.length) {
      if (op === 0x88 || op === 0x8a) return { write: byteReg(op === 0x88 ? base : reg) };
      if (op === 0x89 || op === 0x8b) {
        const write = op === 0x89 ? base : reg;
        const source = op === 0x89 ? reg : base;
        if ((rex & 8) && (i.mnemonic === "movq" || i.mnemonic === "mov") &&
            operandsMatch(i.operands, x86FullRegisters[source], x86FullRegisters[write])) {
          return { write, copyFrom: source };
        }
        return { write };
      }
      if (op === 0x85 || op === 0x39 || op === 0x3b) return {};
      // ADD, OR, AND, SUB or XOR between integer registers.
      if ([0x01,0x09,0x21,0x29,0x31].includes(op)) return { write: base };
      if ([0x03,0x0b,0x23,0x2b,0x33].includes(op)) return { write: reg };
    }
    if ((op === 0x81 || op === 0x83) && raw.length === p + (op === 0x83 ? 1 : word16 && !(rex & 8) ? 2 : 4)) {
      return group === 7 ? {} : { write: base };
    }
    return;
  }
  const lea = op === 0x8d && i.mnemonic.startsWith("lea");
  const move = op >= 0x88 && op <= 0x8b && /^mov[bwlq]?$/.test(i.mnemonic);
  if (!lea && !move) return;
  const write = lea || op === 0x8b ? reg : op === 0x8a ? byteReg(reg) : undefined;
  if (mode === 0 && rm === 5) {
    if (p + 4 !== raw.length) return;
    return lea && (rex & 8) ? { write, pcDestination: reg } : { write };
  }
  // Include only [base + displacement]. An index/scale changes the target.
  let memoryBase = base;
  if (rm === 4) {
    if (p >= raw.length) return;
    const sib = raw[p++];
    if (((sib >>> 3) & 7) !== 4 || (rex & 2) || (mode === 0 && (sib & 7) === 5)) return;
    memoryBase = (sib & 7) | ((rex & 1) << 3);
  }
  const count = mode === 0 ? 0 : mode === 1 ? 1 : 4;
  if (p + count !== raw.length) return;
  const displacement = count === 4 ? raw.readInt32LE(p) : count === 1 ? raw.readInt8(p) : 0;
  // A narrower LEA truncates the result and cannot establish a 64-bit address.
  if (lea && !(rex & 8)) return { write };
  return { write, use: { base: memoryBase, displacement: BigInt(displacement), addressOnly: lea } };
}
