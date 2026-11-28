import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyzeNativeCode } from "../src/native-code.ts";

const apple = process.platform === "darwin";
const decoder = apple ? ["xcrun", "llvm-objdump"] : ["llvm-objdump"];
for (const arch of (apple ? ["arm64", "x86_64"] : [process.arch === "arm64" ? "arm64" : "x86_64"])) {
  test("branch and global object address evidence on " + arch, async t => {
    if (spawnSync(decoder[0], [...decoder.slice(1), "--version"]).status !== 0 ||
        spawnSync("cc", ["--version"]).status !== 0) return t.skip("requires LLVM objdump and a C toolchain");
    const d = mkdtempSync(join(tmpdir(), "ta-xref-"));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    const src = join(d, "example.c"), bin = join(d, "example");
    writeFileSync(src, `volatile unsigned marker = 7;
__attribute__((noinline)) unsigned sample(unsigned n) { return n == 0 ? marker : n - 1; }
int main(int argc, char **argv) { return sample(argc); }`);
    const compile = spawnSync("cc", [...(apple ? ["-arch", arch] : []), "-O0", src, "-o", bin]);
    assert.equal(compile.status, 0, String(compile.stderr));
    const symbols = spawnSync("nm", ["-n", bin], { encoding: "utf8" });
    assert.equal(symbols.status, 0, String(symbols.stderr));
    const marker = /^([a-f0-9]+)\s+[a-z]\s+_?marker$/im.exec(symbols.stdout);
    assert.ok(marker);
    const targetAddress = "0x" + BigInt("0x" + marker[1]).toString(16);
    const bytes = readFileSync(bin);
    const report = await analyzeNativeCode(bytes);
    const sample = report.functions.find(f => f.name === (apple ? "_sample" : "sample"))!;
    const branch = report.references.find(r => r.callerAddress === sample.address && r.kind === "branch" &&
      sample.instructions.some(i => i.address === r.targetAddress));
    assert.ok(branch);
    const data = report.references.find(r => r.callerAddress === sample.address && r.kind === "pc-relative-data" && r.targetAddress === targetAddress);
    assert.ok(data, JSON.stringify(report.references));
    for (const ref of [branch, data]) {
      const instruction = sample.instructions.find(i => i.address === ref.site)!;
      assert.equal(bytes.subarray(ref.byteOffset, ref.byteOffset + ref.sizeBytes).toString("hex"), instruction.bytes);
    }
  });
}

for (const arch of (apple ? ["arm64", "x86_64"] : [process.arch === "arm64" ? "arm64" : "x86_64"])) {
  test("separate computed addresses, indirect destinations and tail branches on " + arch, async t => {
    if (spawnSync(decoder[0], [...decoder.slice(1), "--version"]).status !== 0 ||
        spawnSync("cc", ["--version"]).status !== 0) return t.skip("requires LLVM objdump and a C toolchain");
    const d = mkdtempSync(join(tmpdir(), "ta-xref-forms-"));
    t.after(() => rmSync(d, { recursive: true, force: true }));
    const name = (v: string) => (apple ? "_" : "") + v;
    const exercise = name("exercise"), leaf = name("leaf"), slot = name("slot");
    const define = (v: string) => ".globl " + v + "\n" + (apple ? "" : ".type " + v + ",@function\n") + v + ":";
    const page = slot + (apple ? "@PAGE" : "");
    const body = arch === "x86_64"
      ? [`leaq ${slot}(%rip), %rax`, `callq *${slot}(%rip)`, `jne ${leaf}`, `jmp ${leaf}`]
      : [`adrp x9, ${page}`, "ldr x8, [x10]", "blr x8", `tbz x0, #35, ${leaf}`, `b.eq ${leaf}`, `b ${leaf}`];
    const src = join(d, "forms.S"), main = join(d, "main.c"), bin = join(d, "forms");
    writeFileSync(src, [".text", ".p2align 2", define(exercise), ...body, define(leaf), "ret",
      ".data", ".p2align 3", ".globl " + slot, slot + ":", ".quad " + leaf, ""].join("\n"));
    writeFileSync(main, "int main(void) { return 0; }\n");
    const compile = spawnSync("cc", [...(apple ? ["-arch", arch] : []), src, main, "-o", bin]);
    assert.equal(compile.status, 0, String(compile.stderr));
    const report = await analyzeNativeCode(readFileSync(bin));
    const caller = report.functions.find(f => f.name === exercise)!, target = report.functions.find(f => f.name === leaf)!;
    assert.ok(caller && target);
    const refs = report.references.filter(r => r.callerAddress === caller.address);
    const calls = report.calls.filter(c => c.callerAddress === caller.address);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, "indirect");
    assert.equal(calls[0].callee, null);
    assert.equal(calls[0].targetAddress, null);
    assert.deepEqual(refs.filter(r => r.kind === "branch").map(r => r.targetAddress),
      Array(arch === "arm64" ? 3 : 2).fill(target.address));
    if (arch === "arm64") {
      assert.equal(refs.filter(r => r.kind === "pc-relative-page").length, 1);
      assert.equal(refs.filter(r => r.kind === "pc-relative-data" || r.kind === "pc-relative-address").length, 0);
    } else {
      const data = refs.find(r => r.kind === "pc-relative-data")!;
      assert.equal(data.site, calls[0].site);
      assert.equal(data.targetAddress, refs.find(r => r.kind === "pc-relative-address")!.targetAddress);
      assert.notEqual(data.targetAddress, target.address);
    }
  });
}

test("a symbol annotation cannot supply a RIP-relative memory operand", async () => {
  const { codeReferences } = await import("../src/native-code-xrefs.ts");
  const instructions = [{ address: "0x1000", byteOffset: 0, sizeBytes: 5, bytes: "e803000000",
    mnemonic: "callq", operands: "0x1008 <label with (%rip) text>" }];
  const refs = codeReferences([{ section: ".text", name: "example", address: "0x1000", boundary: "elf-symbol", instructions }], "x86_64");
  assert.deepEqual(refs, []);
});
