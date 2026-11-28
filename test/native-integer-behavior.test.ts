import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { NativeInstruction } from "../src/native-code.ts";

import { recoverIntegerBehavior } from "../src/native-integer-behavior.ts";

function code(...rows: [string, string, string][]): NativeInstruction[] {
  return rows.map(([bytes, mnemonic, operands], index) => ({
    address: "0x" + (0x1000 + index * 4).toString(16), byteOffset: 144 + index * 4,
    sizeBytes: 4, bytes, mnemonic, operands,
  }));
}

const ret: [string,string,string] = ["c0035fd6","ret",""];
const add: [string,string,string] = ["2800000b", "add", "w8, w1, w0"];
const xor: [string,string,string] = ["001d0052", "eor", "w0, w8, #0xff"];

test("recover a byte-backed u32 sum and mask into an unsigned C body", () => {
  const rows = code(add, xor, ret);
  const result = recoverIntegerBehavior(rows);
  assert.equal(result.status, "recovered");
  assert.equal(result.widthBits, 32);
  assert.deepEqual(result.inputs, ["w0", "w1"]);
  assert.deepEqual(result.sites, rows.map(({ mnemonic, operands, ...site }) => site));
  assert.match(result.pseudocode, /uint32_t w8 = .*w1.*\+.*w0/);
  assert.match(result.pseudocode, /w0 = .*w8.*\^.*255/);
  assert.match(result.pseudocode, /return w0;/);
});

test("honor input overwrites and the LLVM numeric annotation for MOVN", () => {
  const overwritten = recoverIntegerBehavior(code(["209a8012", "mov", "w0, #-0x4d2 ; =-1234"], ret));
  assert.deepEqual(overwritten.inputs, []);
  assert.match(overwritten.pseudocode, /4294966062/);
  assert.deepEqual(recoverIntegerBehavior(code(ret)).inputs, ["w0"]);
});

test("support sub immediate, or immediate, and register, and a register copy", () => {
  const rows = code(["08100051","sub","w8, w0, #0x4"], ["290c0032","orr","w9, w1, #0xf"],
    ["2001080a","and","w0, w9, w8"], ["e003002a","mov","w0, w0"], ret);
  const result = recoverIntegerBehavior(rows);
  assert.equal(result.status, "recovered");
  assert.match(result.pseudocode, /w9 .*\|.*15/);
  assert.match(result.pseudocode, /w9.*&.*w8/);
});

test("emit no C for calls, branches, missing returns, unknown registers, or disagreements", () => {
  for (const rows of [code(), code(add), code(ret,ret), code(["00000094","bl","0x0"],ret),
    code(["00000014","b","0x0"],ret), code(xor,ret), code(["2800000b","add","w8, w0, w0"],ret),
    code(["00000000","add","w8, w1, w0"],xor,ret), code(["2000088b","add","x0, x1, x8"],ret),
    code(["2800000b","add","w8, w1, w0; abort()"],xor,ret)]) {
    const result = recoverIntegerBehavior(rows);
    assert.equal(result.status, "partial");
    assert.equal(result.pseudocode, null);
    assert.ok(result.reason);
  }
});

test("require contiguous instruction evidence and bound work on oversized inputs", () => {
  for (const mutation of [{byteOffset: 153}, {address: "0x1008"}, {bytes:"00"}, {sizeBytes:2}]) {
    const rows = code(add, xor, ret);
    Object.assign(rows[1], mutation);
    assert.equal(recoverIntegerBehavior(rows).pseudocode, null);
  }
  const limit = recoverIntegerBehavior(Array(1025).fill(code(ret)[0]));
  assert.equal(limit.status, "partial");
  assert.ok(limit.sites.length < 1025);
});

const cmp17: [string,string,string] = ["1f440071","cmp","w0, #0x11"];
const cmpInputs: [string,string,string] = ["1f00016b","cmp","w0, w1"];
function select(condition: string, bits: number): [string,string,string] {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(0x1a820020 | (bits << 12));
  return [bytes.toString("hex"),"csel","w0, w1, w2, " + condition];
}

test("recover the C compiler's unsigned threshold and identify its three input registers", () => {
  const recovered = recoverIntegerBehavior(code(cmp17,select("lo",3),ret));
  assert.equal(recovered.status, "recovered");
  assert.deepEqual(recovered.inputs, ["w0","w1","w2"]);
  assert.match(recovered.pseudocode, /\? w1 : w2/);
});

test("reject unknown or unsupported flags and discriminate conditional select from control flow", () => {
  const lo = select("lo",3);
  for (const rows of [code(lo,ret), code(cmp17,["2800002b","adds","w8, w1, w0"],lo,ret),
    code(cmp17,select("lt",11),ret), code(cmp17,select("hs",3),ret),
    code(cmp17,["43000054","b.lo","0x100c"],ret), code(["1f440091","cmp","w0, #17"],lo,ret)]) {
    assert.equal(recoverIntegerBehavior(rows).pseudocode, null);
  }
});

test("recover the two previously withheld library instructions and keep their original evidence", () => {
  for (const instruction of [
    ["00648013", "ror", "w0, w0, #0x19"],
    ["0008c05a", "rev", "w0, w0"],
  ] as [string, string, string][]) {
    const rows = code(instruction, ret);
    const result = recoverIntegerBehavior(rows);
    assert.equal(result.status, "recovered");
    assert.deepEqual(result.inputs, ["w0"]);
    assert.deepEqual(result.sites.map(site => site.bytes), [instruction[0], ret[0]]);
  }
});

test("require the exact supported rotate and byte-reversal encodings and operands", () => {
  for (const row of [
    ["00648013", "ror", "w0, w0, #24"],     // shift disagrees with the word
    ["00648013", "ror", "w0, w1, #25"],     // displayed source differs
    ["00648113", "ror", "w0, w0, #25"],     // EXTR of different registers
    ["00e48013", "ror", "w0, w0, #25"],     // bit 5 of imm6 is reserved for W
    ["0064c093", "ror", "w0, w0, #25"],     // 64-bit EXTR
    ["002cc01a", "ror", "w0, w0, #25"],     // RORV uses a register count
    ["0004c05a", "rev", "w0, w0"],          // REV16
    ["000cc0da", "rev", "w0, w0"],          // REV X
    ["0008c05a", "rev", "w0, w1"],
    ["0008c05a", "rev", "x0, x0"],
  ] as [string, string, string][]) {
    const result = recoverIntegerBehavior(code(row, ret));
    assert.equal(result.status, "partial");
    assert.equal(result.pseudocode, null);
  }
});

test("compiled C agrees with independent arithmetic on boundary and generated machine inputs", t => {
  if (spawnSync("cc", ["--version"]).status !== 0) return t.skip("requires a C compiler");
  const functions = [
    {rows: code(add, xor, ret), expected: "(x + y) ^ 255u"},
    {rows: code(["08100051","sub","w8, w0, #4"], ["290c0032","orr","w9, w1, #15"],
      ["2001080a","and","w0, w9, w8"], ret), expected: "(x - 4u) & (y | 15u)"},
    {rows: code(["209a8012","mov","w0, #-1234"], ret), expected: "UINT32_MAX - 1233u"},
  ];
  // Compare against independent bit-by-bit and byte-by-byte C oracles.
  for (let count = 0; count < 32; count++) {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(0x13810020 | (count << 10)); // ROR w0, w1, #count
    functions.push({ rows: code([bytes.toString("hex"), "ror", "w0, w1, #" + count], ret),
      expected: "rotate_one_bit_at_a_time(y, " + count + ")" });
  }
  functions.push({ rows: code(["2008c05a", "rev", "w0, w1"], ret), expected: "reverse_bytes(y)" });
  for (const [name, bits, op] of [
    ["eq",0,"=="], ["ne",1,"!="], ["hs",2,">="], ["cs",2,">="],
    ["lo",3,"<"], ["cc",3,"<"], ["hi",8,">"], ["ls",9,"<="],
  ] as const) {
    functions.push({rows: code(cmp17,select(name,bits),ret), expected: "x " + op + " 17u ? y : 0"});
  }
  functions.push(
    {rows: code(cmpInputs,["e0031f2a","mov","w0, wzr"],select("lo",3),ret), expected:"x < y ? y : 0"},
    {rows: code(cmpInputs,cmp17,select("eq",0),ret), expected:"x == 17u ? y : 0"},
    {rows: code(cmpInputs,["6080821a","csel","w0, w3, w2, hi"],ret), expected:"x > y ? 89u : 0"},
  );
  const definitions = functions.map(({rows}, index) => {
    const got = recoverIntegerBehavior(rows);
    assert.equal(got.status, "recovered");
    const args = Array.from({length: 8}, (_, n) => "uint32_t w" + n).join(", ");
    return `static uint32_t recovered${index}(${args}) {
${got.pseudocode}
}`;
  });
  const cases = functions.map(({expected}, i) =>
    `if (recovered${i}(x,y,0,89,0,0,0,0) != (uint32_t)(${expected})) return ${i + 1};`);
  const dir = mkdtempSync(join(tmpdir(), "ta-u32-recovered-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "fixture.c"), program = join(dir, "fixture");
  writeFileSync(source, `#include <stdint.h>
${definitions.join("\n")}
static uint32_t rotate_one_bit_at_a_time(uint32_t x, unsigned count) {
  for (unsigned i=0; i<count; i++) x = x/2u + (x%2u)*UINT32_C(0x80000000);
  return x;
}
static uint32_t reverse_bytes(uint32_t x) {
  uint32_t out=0;
  for (unsigned i=0; i<4; i++) { out = out*256u + x%256u; x /= 256u; }
  return out;
}
static int compare(uint32_t x, uint32_t y) { ${cases.join("\n")} return 0; }
int main(void) {
  const uint32_t values[] = {0, 1, 4, 16, 17, 18, 255, 0x7fffffffu, 0x80000000u, 0xfffffffeu, UINT32_MAX};
  for (int i=0; i<11; i++) for (int j=0; j<11; j++) if (compare(values[i],values[j])) return 1;
  uint32_t x=1, y=42;
  for (int i=0; i<512; i++) {
    x=x*1664525u+1013904223u; y=y*22695477u+1u;
    if (compare(x,y)) return 2;
  }
  return 0;
}`);
  const built = spawnSync("cc", ["-std=c11", "-O2", source, "-o", program], {encoding:"utf8"});
  assert.equal(built.status, 0, built.stderr);
  assert.equal(spawnSync(program, [], {timeout: 5000}).status, 0);
});
