import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { synthesizeInt8Kernels } from "../src/int8-linear-synthesis.ts";

test("frequent signed column pairs are shared across rows even when their alignment differs", () => {
  const w = [[0,2,-3,4],[1,2,-3,0],[0,2,-3,0]];
  const result = synthesizeInt8Kernels(w,[1,-1,0]);
  assert.deepEqual(result.report,{algorithm:"adjacent-pairs-v1",rows:3,columns:4,nonzeroTerms:8,
    pairOccurrences:5,distinctPairs:3,sharedDefinitions:1,sharedUses:3,sharedReuses:2,
    direct:{multiplications:8,additions:8},factored:{multiplications:4,additions:6}});
  assert.deepEqual(synthesizeInt8Kernels(w,[1,-1,0]),result);
  for (const [source,counts] of [[result.directC,result.report.direct],[result.factoredC,result.report.factored]] as const) {
    assert.equal((source.match(/ \* /gu) ?? []).length,counts.multiplications);
    assert.equal((source.match(/ \+= | \+ /gu) ?? []).length,counts.additions);
  }
});

test("overlap tie order, signed coefficients and exact column identity bound the common terms", () => {
  const overlap = synthesizeInt8Kernels([[2,-3,0,5,7],[2,-3,0,5,7],[0,-3,0,5,7]],[0,0,0]);
  assert.deepEqual(overlap.report.factored, {multiplications:7, additions:9});
  assert.equal(overlap.report.pairOccurrences,8);
  assert.equal(overlap.report.sharedDefinitions,1);
  assert.equal(overlap.report.sharedUses,3);
  // The last two pairs both occur three times. The earlier one consumes the common column.
  assert.match(overlap.factoredC, /const int32_t pair_1 = \(\(int32_t\)input\[1\] \* -3\) \+ \(\(int32_t\)input\[3\] \* 5\);/u);
  const different = synthesizeInt8Kernels([[2,-3,0],[2,3,0],[0,2,-3]],[0,0,0]);
  assert.equal(different.report.sharedDefinitions,0);
  assert.equal(different.factoredC,different.directC);
});

const cc = "/usr/bin/cc";
async function verifyNative(weights: number[][], bias: number[], vectors: number[][], optimize = "-O2") {
  const tmp = await mkdtemp(join(tmpdir(),"ta-int8-synth-"));
  try {
    const result = synthesizeInt8Kernels(weights,bias);
    const refs = vectors.map(vector => weights.map((row,r) => row.reduce(
      (sum,w,c) => sum + BigInt(w) * BigInt(vector[c]), BigInt(bias[r]))));
    const literal = (v: bigint | number) => BigInt(v) === -2147483648n ? "INT32_MIN" : String(v);
    const table = (rows: (bigint | number)[][]) => rows.map(row => "    {"+row.map(literal).join(",")+"}").join(",\n");
    const driver = [
      "#include <stdint.h>",
      "void direct(const int8_t *, int32_t *);",
      "void factored(const int8_t *, int32_t *);",
      "int main(void) {",
      "  static const int8_t x["+vectors.length+"]["+weights[0].length+"] = {\n"+table(vectors)+"\n  };",
      "  static const int32_t y["+vectors.length+"]["+weights.length+"] = {\n"+table(refs)+"\n  };",
      "  int32_t a["+weights.length+"], b["+weights.length+"];",
      "  for (unsigned v=0; v<"+vectors.length+"u; ++v) {",
      // Both guards differ from the expected value, including an expected zero.
      "    for (unsigned r=0; r<"+weights.length+"u; ++r) { a[r] = y[v][r] == 0 ? 1 : 0; b[r] = a[r]; }",
      "    direct(x[v],a); factored(x[v],b);",
      "    for (unsigned r=0; r<"+weights.length+"u; ++r) if (a[r] != y[v][r] || b[r] != y[v][r]) return 1;",
      "  }", "  return 0;", "}", "",
    ].join("\n");
    const flags = ["-std=c11","-pedantic","-Wall","-Wextra","-Werror",optimize];
    const run = (path: string,args: string[]) => execFileSync(path,args,{cwd:tmp,timeout:120_000,stdio:"pipe"});
    for (const [name,source] of [["direct",result.directC],["factored",result.factoredC]]) {
      await writeFile(join(tmp,name+".c"),source);
      run(cc,[...flags,"-Dta_linear="+name,"-c",name+".c","-o",name+".o"]);
    }
    await writeFile(join(tmp,"check.c"),driver);
    run(cc,[...flags,"check.c","direct.o","factored.o","-o","check"]);
    run(join(tmp,"check"),[]);
    return result.report;
  } finally {
    await rm(tmp,{recursive:true,force:true});
  }
}

test("C11 under strict warnings matches independent wide integer dot products, including int32 endpoints", {skip:!existsSync(cc)}, async () => {
  const extrema = [-128,-127,-1,0,1,126,127];
  await verifyNative([[0,0],[0,0]],[-2147483648,2147483647],extrema.map(x=>[x,-1]));
  const input = extrema.flatMap(a=>extrema.map(b=>[a,b,17,0]));
  const w = [[-128,127,0,0],[-128,127,0,0],[0,-1,1,0],[0,0,0,0]];
  const r = await verifyNative(w,[-2147483648+32512,2147483647-32513,27,0],input);
  assert.equal(r.sharedUses,2);
});

test("mixed sparse rows and overlapping pairs remain exact on reproducible nonconstant inputs", {skip: !existsSync(cc)}, async () => {
  let state = 2197;
  function draw() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 16) & 255;
  }
  const width = 37;
  const template = Array.from({ length: width }, () => draw() % 4 ? draw() - 128 : 0);
  const weights = Array.from({ length: 19 }, () => template.map(value => draw() % 5 ? value : draw() - 128));
  const bias = weights.map(() => 37 - draw());
  const vectors = Array.from({ length: 31 }, () => Array.from({ length: width }, () => draw() - 128));
  const { sharedUses, sharedDefinitions } = await verifyNative(weights, bias, vectors);
  assert.ok(sharedDefinitions > 0);
  assert.ok(sharedUses >= 2 * sharedDefinitions);
});

test("the full 65536-term matrix compiles as bounded-depth statements and executes exactly", {skip:!existsSync(cc)}, async () => {
  const w = Array.from({length:64},(_,r) => Array.from({length:1024},(_,c) => (r+c)%2 ? -128 : 127));
  const b = Array.from({length:64},(_,i)=>173-i);
  const vector = Array.from({length:1024},(_,i)=>(i*31)%256-128);
  const result = await verifyNative(w,b,[vector],"-O0");
  assert.equal(result.nonzeroTerms,65536);
  assert.equal(result.pairOccurrences,64*1023);
  assert.equal(result.sharedUses,64*512);
  assert.equal(result.sharedDefinitions,2*512);
});
