import assert from "node:assert/strict";
import test from "node:test";
import type { NativeFunction, NativeInstruction } from "../src/native-code.ts";
import { codeReferences } from "../src/native-code-xrefs.ts";

type Ins = [string, string, string];
const arm = {
  producer: ["0a000090", "adrp", "x10, 0x1000"], load: ["480540b9", "ldr", "w8, [x10, #4]"],
  nop: ["1f2003d5","nop",""], other: ["21040011", "add", "w1, w1, #1"],
  clobber: ["2a040011", "add", "w10, w1, #1"], control: ["00000094","bl","0x1004"],
  unknown: ["7f2303d5", "pacibsp",""],
} satisfies Record<string, Ins>;
const x86 = {
  producer: ["4c8d1500000000", "leaq", "(%rip), %r10"], load: ["418b4204","movl","4(%r10), %eax"],
  nop: ["90","nop",""], other: ["83c101","addl","$1, %ecx"], clobber: ["4183c201","addl","$1, %r10d"],
  control: ["e800000000","callq","0x100c"], unknown:["c9","leave",""],
} satisfies Record<string, Ins>;

function input(rows: Ins[], gapAt?: number): NativeFunction {
  let addr=0x1000, off=0;
  const instructions = rows.map(([bytes,mnemonic,operands], index): NativeInstruction => {
    if (index === gapAt) addr += 8;
    const sizeBytes = bytes.length/2;
    const row = {address:"0x"+addr.toString(16),byteOffset:off,sizeBytes,bytes,mnemonic,operands};
    addr += sizeBytes; off += sizeBytes;
    return row;
  });
  return { name:"source_fixture", address:"0x1000", section:".text", boundary:"elf-symbol", instructions };
}

for (const arch of ["arm64","x86_64"] as const) {
  const s = arch === "arm64" ? arm : x86;
  const target = arch === "arm64" ? "0x1004" : "0x100b";
  test("nonadjacent " + arch + " loads retain exact producer, intervening sites and signed displacement", () => {
    const f = input([s.producer,s.nop,s.other,s.load]);
    const ref = codeReferences([f],arch).find(row => row.kind === "pc-relative-data");
    assert.ok(ref);
    assert.equal(ref.targetAddress, target);
    assert.equal(ref.site, f.instructions[3].address);
    assert.equal(ref.via!.site, "0x1000");
    assert.deepEqual(ref.through, f.instructions.slice(1,3).map(i => ({site:i.address,byteOffset:i.byteOffset,sizeBytes:i.sizeBytes})));
  });
  test("bounded " + arch + " data-flow stops at alias writes, calls, unknown effects and gaps", () => {
    for(const row of [s.clobber,s.control,s.unknown,[s.other[0],"<unknown>",""] as Ins]) {
      const f = input([s.producer,row,s.load]);
      assert.ok(!codeReferences([f],arch).some(r => r.kind === "pc-relative-data"),row[1]);
    }
    assert.ok(!codeReferences([input([s.producer,s.nop,s.load],2)],arch).some(r=>r.kind==="pc-relative-data"));
    for(const count of [8,9]) {
      const f = input([s.producer,...Array(count).fill(s.nop),s.load]);
      assert.equal(codeReferences([f],arch).some(r=>r.kind==="pc-relative-data"),count===8);
    }
  });
}

test("stop before known branch targets that can bypass the address producer", () => {
  const x = input([["eb07","jmp","0x1009"],x86.producer,x86.nop,x86.load]);
  assert.ok(!codeReferences([x],"x86_64").some(r=>r.kind==="pc-relative-data"));
  const a = input([["02000014","b","0x1008"],arm.producer,arm.nop,arm.load]);
  assert.ok(!codeReferences([a],"arm64").some(r=>r.kind==="pc-relative-data"));
});

test("x86 high-byte writes kill the corresponding legacy register, not RSP", () => {
  const f = input([["488d0500000000","leaq","(%rip), %rax"],["88cc","movb","%cl, %ah"],["8b00","movl","(%rax), %eax"]]);
  assert.ok(!codeReferences([f],"x86_64").some(r=>r.kind==="pc-relative-data"));
});

test("x86 signed offsets retain high registers and refuse indexed or segment-relative loads", () => {
  const negative: Ins = ["498b42f8", "movq", "-8(%r10), %rax"];
  const f = input([x86.producer,x86.nop,negative]);
  assert.equal(codeReferences([f],"x86_64").find(r=>r.kind==="pc-relative-data")?.targetAddress,"0xfff");
  for (const op of [
    ["4b8b044a","movq","(%r10,%r9,2), %rax"], ["64498b02","movq","%fs:(%r10), %rax"],
    ["67418b02","movl","(%r10d), %eax"],
  ] as Ins[]) {
    assert.ok(!codeReferences([input([x86.producer,x86.nop,op])],"x86_64").some(r=>r.kind==="pc-relative-data"));
  }
});

test("derived ARM64 addresses include the producer, arithmetic and use and expire at the original limit", () => {
  const sum: Ins = ["4b410091","add","x11, x10, #16"];
  const read: Ins = ["680540b9","ldr","w8, [x11, #4]"];
  const f = input([arm.producer,sum,arm.nop,read]);
  const ref = codeReferences([f],"arm64").find(r=>r.kind==="pc-relative-data")!;
  assert.equal(ref.targetAddress,"0x1014");
  assert.equal(ref.via!.site,"0x1000");
  assert.deepEqual(ref.through?.map(s=>s.site),["0x1004","0x1008"]);
  assert.ok(!codeReferences([input([arm.producer,sum,...Array(8).fill(arm.nop),read])],"arm64").some(r=>r.kind==="pc-relative-data"));
});

const copies = {
  arm64: {
    copy: ["eb030aaa", "mov", "x11, x10"],
    self: ["eb030baa", "mov", "x11, x11"],
    next: ["ec030baa", "mov", "x12, x11"],
    read: ["680540b9", "ldr", "w8, [x11, #4]"],
    nextRead: ["880540b9", "ldr", "w8, [x12, #4]"],
    narrow: ["eb030a2a", "mov", "w11, w10"],
    unknownSource: ["eb0301aa", "mov", "x11, x1"],
    mismatched: ["eb030aaa", "mov", "x11, x1"],
  },
  x86_64: {
    copy: ["4d89d3", "movq", "%r10, %r11"],
    self: ["4d89db", "movq", "%r11, %r11"],
    next: ["4d8be3", "movq", "%r11, %r12"],
    read: ["418b4304", "movl", "4(%r11), %eax"],
    nextRead: ["418b442404", "movl", "4(%r12), %eax"],
    narrow: ["4589d3", "movl", "%r10d, %r11d"],
    unknownSource: ["4989cb", "movq", "%rcx, %r11"],
    mismatched: ["4d89d3", "movq", "%rcx, %r11"],
  },
} satisfies Record<string, Record<string, Ins>>;

for (const arch of ["arm64", "x86_64"] as const) {
  const s = arch === "arm64" ? arm : x86;
  const c = copies[arch];
  const target = arch === "arm64" ? "0x1004" : "0x100b";
  const reads = (fn: NativeFunction) => codeReferences([fn], arch).filter(row => row.kind === "pc-relative-data");

  test(arch + " reads through two full-width copies after the source is overwritten", () => {
    const fn = input([s.producer, c.copy, s.clobber, c.self, c.next, c.narrow, c.nextRead, c.read, s.load]);
    const result = reads(fn);
    assert.equal(result.length, 1);
    assert.equal(result[0].site, fn.instructions[6].address);
    assert.equal(result[0].targetAddress, target);
    assert.equal(result[0].via?.site, fn.instructions[0].address);
    assert.deepEqual(result[0].through?.map(row => row.site), fn.instructions.slice(1, 6).map(i => i.address));
  });

  test(arch + " copying an unknown or partial value invalidates the destination", () => {
    for (const invalidation of [c.narrow, c.unknownSource, c.mismatched]) {
      assert.deepEqual(reads(input([s.producer, c.copy, invalidation, c.read])), []);
    }
  });

  test(arch + " copies preserve the original distance bound and respect control flow", () => {
    for (const count of [7, 8]) {
      const fn = input([s.producer, ...Array(count).fill(s.nop), c.copy, c.read]);
      assert.equal(reads(fn).length, count === 7 ? 1 : 0);
    }
    assert.deepEqual(reads(input([s.producer, c.copy, s.control, c.read])), []);
    assert.deepEqual(reads(input([s.producer, c.copy, c.read], 1)), []);
  });
}
