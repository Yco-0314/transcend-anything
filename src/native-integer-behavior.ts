import type { NativeInstruction } from "./native-code.ts";

type Operation = { mnemonic: string; operands: string[] };
const binary = new Map([["add","+"], ["sub","-"], ["and","&"], ["orr","|"], ["eor","^"]]);
const conditionNames = new Map([[0,"eq"], [1,"ne"], [2,"hs"], [3,"lo"], [8,"hi"], [9,"ls"]]);
const relations = new Map([["eq","=="], ["ne","!="], ["hs",">="], ["lo","<"], ["hi",">"], ["ls","<="]]);
const w = (index: number) => index === 31 ? "wzr" : "w" + index;
const imm = (value: number) => "#" + (value >>> 0);

// A64 logical immediates repeat a rotated run of ones in a 2/4/8/16/32-bit element.
function logicalImmediate(word: number): number | null {
  const imms = (word >>> 10) & 63;
  const length = 31 - Math.clz32((~imms) & 63);
  if (length < 1) return null;
  const size = 1 << length;
  const ones = 1 + (imms & (size - 1));
  if (ones === size) return null;
  const rotate = (word >>> 16) & (size - 1);
  let value = 0;
  for (let bit = 0; bit < 32; bit++) {
    if (((bit + rotate) % size) < ones) value |= 1 << bit;
  }
  return value >>> 0;
}

function decode(word: number): Operation | null {
  if (word === 0xd65f03c0) return { mnemonic: "ret", operands: [] };
  const dest = w(word & 31), left = w((word >>> 5) & 31), right = w((word >>> 16) & 31);
  if ((word & 0xfffffc00) === 0x5ac00800) return { mnemonic: "rev", operands: [dest, left] };
  // ROR immediate aliases a 32-bit EXTR with identical sources and imm6 < 32.
  if ((word & 0xffe08000) === 0x13800000 && left === right) {
    return { mnemonic: "ror", operands: [dest, left, imm((word >>> 10) & 31)] };
  }
  // CMP aliases SUBS WZR, Wn, #imm or SUBS WZR, Wn, Wm with no shift.
  if ((word & 0xffc0001f) === 0x7100001f && left !== "wzr") {
    return { mnemonic: "cmp", operands: [left, imm((word >>> 10) & 4095)] };
  }
  if ((word & 0xffe0fc1f) === 0x6b00001f) return { mnemonic: "cmp", operands: [left, right] };
  if ((word & 0xffe00c00) === 0x1a800000) {
    const condition = conditionNames.get((word >>> 12) & 15);
    return condition ? { mnemonic: "csel", operands: [dest, left, right, condition] } : null;
  }
  const arithmetic = word & 0x40000000 ? "sub" : "add";
  if ((word & 0xbfe0fc00) === 0x0b000000) {
    return { mnemonic: arithmetic, operands: [dest, left, right] };
  }
  // Unshifted ADD/SUB immediate treats register 31 as SP, outside the register-only ABI.
  if ((word & 0xbfc00000) === 0x11000000 && left !== "wzr") {
    return { mnemonic: arithmetic, operands: [dest, left, imm((word >>> 10) & 4095)] };
  }
  const opc = (word >>> 29) & 3;
  if ((word & 0x9f800000) === 0x12800000 && (opc === 0 || opc === 2)) {
    const half = (word >>> 21) & 3;
    if (half > 1) return null;
    const value = ((word >>> 5) & 65535) << (16 * half);
    return { mnemonic: "mov", operands: [dest, imm(opc === 0 ? ~value : value)] };
  }
  const mnemonic = ["and","orr","eor"][opc];
  if (!mnemonic) return null;
  let rhs: string;
  if ((word & 0x9fe0fc00) === 0x0a000000) rhs = right;
  else if ((word & 0x9fc00000) === 0x12000000) {
    const mask = logicalImmediate(word);
    if (mask === null) return null;
    rhs = imm(mask);
  } else return null;
  return { mnemonic, operands: [dest, left, rhs] };
}

function canonical(token: string) {
  if (token === "cs") return "hs";
  if (token === "cc") return "lo";
  const match = /^#(-?)(0x[0-9a-f]{1,8}|[0-9]{1,10})$/i.exec(token);
  if (!match) return token;
  const value = Number(match[2]) * (match[1] ? -1 : 1);
  return value >= -0x80000000 && value <= 0xffffffff ? imm(value) : token;
}

function checkedOperation(instruction: NativeInstruction) {
  const decoded = decode(Buffer.from(instruction.bytes, "hex").readUInt32LE());
  if (!decoded || instruction.operands.length > 128) return null;
  if (decoded.mnemonic === "orr" && decoded.operands[1] === "wzr" && instruction.mnemonic === "mov") {
    decoded.mnemonic = "mov";
    decoded.operands.splice(1, 1);
  }
  const source = instruction.operands.replace(/\s*(?:;|\/\/)\s*=\s*-?\d+\s*$/, "").trim();
  const tokens = source ? source.split(",").map(s => canonical(s.trim())) : [];
  if (decoded.mnemonic === "ret" && source === "x30") tokens.length = 0;
  return instruction.mnemonic === decoded.mnemonic && tokens.length === decoded.operands.length &&
    tokens.every((value, index) => value === decoded.operands[index]) ? decoded : null;
}

// The caller supplies one complete observed AArch64 function. The result describes w0 at RET
// in terms of the incoming register state. A symbol's source-level type is not observable here.
export function recoverIntegerBehavior(instructions: readonly NativeInstruction[]) {
  const sites: Pick<NativeInstruction, "address"|"byteOffset"|"sizeBytes"|"bytes">[] = [];
  const entry = new Set<string>(), written = new Set<string>();
  const body: string[] = [];
  let hasComparison = false;
  function result(status: "recovered" | "partial", reason: string | null) {
    return { status, architecture: "arm64", abi: "AAPCS64 integer register state", widthBits: 32,
      semantics: "unsigned modulo 2^32", inputs: [...entry].sort(), sites, reason,
      pseudocode: status === "recovered" ? body.join("\n") : null };
  }
  if (instructions.length > 128) return result("partial", "Function exceeds the 128-instruction limit.");
  function read(operand: string): string | null {
    if (operand === "wzr") return "UINT32_C(0)";
    if (operand.startsWith("#")) return "UINT32_C(" + operand.slice(1) + ")";
    if (written.has(operand)) return operand;
    if (!/^w[0-7]$/.test(operand)) return null;
    entry.add(operand);
    return operand;
  }
  for (const [index, instruction] of instructions.entries()) {
    const {address, byteOffset, sizeBytes, bytes} = instruction;
    const previous = sites.at(-1);
    if (!/^0x[0-9a-f]{1,16}$/i.test(address) || BigInt(address) % 4n !== 0n ||
        !Number.isSafeInteger(byteOffset) || byteOffset < 0 || byteOffset > Number.MAX_SAFE_INTEGER - 4 ||
        sizeBytes !== 4 || !/^[0-9a-f]{8}$/i.test(bytes) || (previous &&
          (BigInt(address) !== BigInt(previous.address) + 4n || byteOffset !== previous.byteOffset + 4))) {
      return result("partial", "Invalid or noncontiguous instruction evidence at row " + index + ".");
    }
    sites.push({address, byteOffset, sizeBytes, bytes});
    const op = checkedOperation(instruction);
    if (!op) return result("partial", "Unsupported instruction or disassembly disagreement at " + address + ".");
    if (op.mnemonic === "ret") {
      if (index !== instructions.length - 1) return result("partial", "Instructions follow the return at " + address + ".");
      read("w0");
      body.push("return w0;");
      return result("recovered", null);
    }
    if (op.mnemonic === "cmp") {
      const [left, right] = op.operands.map(read);
      if (left === null || right === null) return result("partial", "Comparison input is undefined at " + address + ".");
      // Materialize at CMP time: later instructions may overwrite either register
      // while leaving NZCV intact. The admitted conditions only use unsigned order.
      body.push((hasComparison ? "" : "int ") + "comparison = (" + left + " > " + right + ") - (" + left + " < " + right + ");");
      hasComparison = true;
      continue;
    }
    const [dest, ...sources] = op.operands;
    const condition = op.mnemonic === "csel" ? sources.pop() : undefined;
    if (condition && !hasComparison) return result("partial", "Conditional select has no proven comparison at " + address + ".");
    if (!/^w(?:[0-9]|1[0-7])$/.test(dest)) return result("partial", "Unsupported destination at " + address + ".");
    const args = sources.map(read);
    if (args.includes(null)) return result("partial", "Register has no known input or definition at " + address + ".");
    const declare = !written.has(dest) && Number(dest.slice(1)) >= 8 ? "uint32_t " : "";
    let expression = args[0];
    if (condition) expression = "(comparison " + relations.get(condition) + " 0) ? " + args[0] + " : " + args[1];
    else if (op.mnemonic === "ror") {
      const count = Number(sources[1].slice(1));
      if (count > 0) expression = `(uint32_t)(((uintmax_t)${args[0]} >> ${count}) | ((uintmax_t)${args[0]} << ${32 - count}))`;
    } else if (op.mnemonic === "rev") {
      const x = "(uintmax_t)" + args[0];
      expression = `(uint32_t)((${x} >> 24) | ((${x} >> 8) & 0xff00u) | ((${x} & 0xff00u) << 8) | (${x} << 24))`;
    } else if (op.mnemonic !== "mov") {
      expression = "(uint32_t)((uintmax_t)" + args[0] + " " + binary.get(op.mnemonic) + " " + args[1] + ")";
    }
    body.push(declare + dest + " = " + expression + ";");
    written.add(dest);
  }
  return result("partial", "Missing terminal AArch64 return.");
}
