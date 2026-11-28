import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyzeNativeCode } from "../src/native-code.ts";

const apple = process.platform === "darwin";
const backend = apple ? ["xcrun", "llvm-objdump"] : ["llvm-objdump"];
const available = spawnSync(backend[0], [...backend.slice(1), "--version"]).status === 0;
const fixture = (name: string) => new URL("./native-code-fixtures/" + name, import.meta.url);
const source = readFileSync(fixture("recursion.c"), "utf8");

test("unknown files, relocatable files and abort are explicit", async () => {
  assert.equal((await analyzeNativeCode(Buffer.from("sample"))).status, "unrecognized");
  const header = Buffer.alloc(64);
  Buffer.from([0x7f, 69, 76, 70, 2, 1, 1]).copy(header);
  header.writeUInt16LE(1, 16);
  header.writeUInt16LE(62, 18);
  const report = await analyzeNativeCode(header);
  assert.equal(report.status, "partial");
  assert.equal(report.calls.length, 0);
  await assert.rejects(analyzeNativeCode(header, AbortSignal.abort()));
});

for (const arch of (apple ? ["arm64", "x86_64"] : [process.arch === "arm64" ? "arm64" : "x86_64"])) {
  test("recover direct, self-recursive, mutually recursive and unknown calls on " + arch, (t) => {
    if (!available || spawnSync("cc", ["--version"]).status !== 0) return t.skip("requires a C compiler and LLVM objdump");
    return (async () => {
      const dir = mkdtempSync(join(tmpdir(), "ta-native-code-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const input = join(dir, "sample.c"), binary = join(dir, "sample");
      writeFileSync(input, source);
      const compiler = spawnSync("cc", [...(apple ? ["-arch", arch] : []), "-O0", "-fno-optimize-sibling-calls", input, "-o", binary]);
      assert.equal(compiler.status, 0, String(compiler.stderr));
      const bytes = readFileSync(binary);
      const report = await analyzeNativeCode(bytes);
      const name = (s: string) => (apple ? "_" : "") + s;
      assert.equal(report.sha256, createHash("sha256").update(bytes).digest("hex"));
      assert.equal(report.architecture, arch);
      assert.ok(Array.isArray(report.unattributed));
      assert.match(report.decoderVersion ?? "", /LLVM version/i);
      assert.ok(report.functions.every(f => f.boundary !== "unattributed"));
      assert.ok(report.functions.some(f => f.name === name("odd")), JSON.stringify(report.limitations));
      for (const [from,to] of [["odd","even"], ["even","odd"], ["triangle","triangle"], ["main","apply"]]) {
        assert.ok(report.calls.some(c => c.caller === name(from) && c.callee === name(to)), from + " -> " + to);
      }
      assert.ok(report.calls.some(c => c.caller === name("apply") && c.kind === "indirect" && c.callee === null && c.targetAddress === null));
      assert.ok(report.recursiveGroups.some(g => g.length === 2 && g.includes(name("even")) && g.includes(name("odd"))));
      assert.ok(report.recursiveGroups.some(g => g.length === 1 && g[0] === name("triangle")));
      for (const fn of report.functions) {
        for (const i of fn.instructions) assert.equal(i.bytes, bytes.subarray(i.byteOffset, i.byteOffset + i.sizeBytes).toString("hex"));
      }
      if (apple) {
        assert.equal(spawnSync("strip", ["-x", binary]).status, 0);
        // Full strip removes the symbol names, but LC_FUNCTION_STARTS keeps the boundaries.
        assert.equal(spawnSync("strip", ["-s", "/dev/null", binary]).status, 0);
        const stripped = await analyzeNativeCode(readFileSync(binary));
        assert.ok(stripped.functions.filter(f => f.boundary === "macho-function-start").length >= 4);
        assert.ok(stripped.recursiveGroups.some(g => g.length === 2));
      }
    })();
  });
}

for (const arch of ["x86_64", "aarch64"]) {
  for (const stripped of [false, true]) {
    test("linked ELF " + arch + (stripped ? " without symbols" : " with symbols"), async (t) => {
      if (!available) return t.skip("requires LLVM objdump");
      const bytes = readFileSync(fixture(arch + (stripped ? "-stripped" : "") + ".elf"));
      const report = await analyzeNativeCode(bytes);
      assert.equal(report.format, "elf");
      assert.equal(report.architecture, arch === "aarch64" ? "arm64" : arch);
      assert.equal(report.functions.length, 5);
      assert.ok(report.functions.every(f => f.boundary === (stripped ? "elf-unwind" : "elf-symbol")));
      assert.ok(report.recursiveGroups.some(group => group.length === 2));
      assert.ok(report.recursiveGroups.some(group => group.length === 1));
      assert.equal(report.calls.filter(c => c.callee !== null).length, 5);
      assert.equal(report.calls.filter(c => c.kind === "indirect" && c.callee === null).length, 1);
      if (!stripped) assert.ok(report.calls.some(c => c.caller === "main" && c.callee === "triangle"));
      if (arch === "x86_64") assert.ok(report.unattributed.length > 0, "padding between ELF symbols");
      for (const fn of [...report.functions, ...report.unattributed]) {
        for (const i of fn.instructions) assert.equal(i.bytes, bytes.subarray(i.byteOffset, i.byteOffset + i.sizeBytes).toString("hex"));
      }
    });
  }
}

test("an undecodable ARM word cannot assign subsequent calls to a function across the gap", async t => {
  if (!available) return t.skip("requires LLVM objdump");
  const bytes = readFileSync(fixture("aarch64.elf"));
  const initial = await analyzeNativeCode(bytes);
  const even = initial.functions.find(fn => fn.name === "even")!;
  bytes.writeUInt32LE(0xffffffff, even.instructions[1].byteOffset);
  const altered = await analyzeNativeCode(bytes);
  assert.equal(altered.status, "partial");
  assert.ok(altered.calls.every(c => c.caller !== "even"));
  assert.ok(altered.functions.find(f => f.name === "odd")!.instructions.length > 0);
});
