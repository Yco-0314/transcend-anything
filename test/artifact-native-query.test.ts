import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
function run(root: string, ...args: string[]) {
  return JSON.parse(execFileSync(process.execPath, [cli, "--workspace", root, ...args], { encoding: "utf8" }));
}

test("both offline native profiles are discoverable and replay an unrecognized file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-native-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "sample");
  await writeFile(input, "no native header");
  const profiles = run(root, "artifact-capabilities").capabilities;
  for (const id of ["inspect-native-code", "inspect-native-languages"]) {
    assert.ok(profiles.some(p => p.id === id), id);
    const { runDirectory, capture } = run(root, "artifact-capture", id, input);
    assert.equal(JSON.parse(await readFile(join(runDirectory, "evidence.json"), "utf8")).observation.status, "unrecognized");
    assert.deepEqual(run(root, "artifact-replay", runDirectory).capture, capture);
  }
});

test("a call query answers both directions from the verified archive after deleting the linked library", { skip: process.platform !== "darwin" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-native-query-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "arithmetic.c");
  const target = join(root, "arithmetic.dylib");
  await writeFile(source, "__attribute__((noinline)) static unsigned adjust(unsigned x){return x+3u;}\nunsigned twice(unsigned x){return 2u*adjust(x);}\n");
  execFileSync("/usr/bin/clang", ["-O0", "-dynamiclib", source, "-o", target]);
  const { runDirectory, capture } = run(root, "artifact-capture", "inspect-native-code", target);
  const { observation } = JSON.parse(await readFile(join(runDirectory, "evidence.json"), "utf8"));
  const find = (name: string) => observation.functions.find(f => f.name === name).address;
  const twice = find("_twice"), adjust = find("_adjust");
  await rm(target);
  const callees = run(root, "native-call-graph", runDirectory, twice, "callees", "1");
  assert.equal(callees.evidenceId, capture.evidenceId);
  assert.ok(callees.edges.some(e => e.targetAddress === adjust));
  const callers = run(root, "native-call-graph", runDirectory, adjust, "callers", "1");
  assert.ok(callers.edges.some(e => e.callerAddress === twice));
  const ref = run(root, "native-xrefs", runDirectory, "to", "va:" + adjust).references.find(r => r.kind === "call");
  assert.equal(ref.evidence.callerAddress, twice);
  assert.deepEqual(run(root, "native-xrefs", runDirectory, "from", ref.from).references.find(r => r.kind === "call"), ref);
  await writeFile(join(runDirectory, "evidence.json"), " ", { flag: "a" });
  assert.throws(() => run(root, "native-call-graph", runDirectory, adjust, "callers", "1"), /digest differs/);
});

test("metadata references take a reviewer from a stored Swift property record to its spelling and back", { skip: process.platform !== "darwin" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-field-refs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "Position.swift"), lib = join(root, "Position.dylib");
  await writeFile(source, "public struct Position { public var latitude: Int32 }\n");
  execFileSync("/usr/bin/xcrun", ["swiftc", "-emit-library", source, "-o", lib]);
  const { runDirectory } = run(root, "artifact-capture", "inspect-native-languages", lib);
  const { references } = run(root, "native-xrefs", runDirectory);
  const field = references.find(r => r.kind === "swift-field-name" && r.evidence.label === "latitude");
  assert.ok(field);
  assert.equal((await readFile(lib)).subarray(field.evidence.targetByteOffset, field.evidence.targetByteOffset + 8).toString(), "latitude");
  assert.deepEqual(run(root, "native-xrefs", runDirectory, "to", field.to).references, [field]);
});

test("recovered arm64 leaf behavior compiles and agrees with the original at unsigned boundaries", { skip: process.platform !== "darwin" || process.arch !== "arm64" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-native-behavior-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "transform.c"), dylib = join(root, "transform.dylib");
  await writeFile(source, "#include <stdint.h>\nuint32_t transform(uint32_t x, uint32_t y){return (x^y)+19u;}\n");
  execFileSync("/usr/bin/clang", ["-O2", "-dynamiclib", source, "-o", dylib]);
  const { runDirectory, capture } = run(root, "artifact-capture", "inspect-native-code", dylib);
  const { observation } = JSON.parse(await readFile(join(runDirectory, "evidence.json"), "utf8"));
  const leaf = observation.functions.find(f => f.name === "_transform");
  const report = run(root, "native-integer-behavior", runDirectory, leaf.address);
  assert.equal(report.evidenceId, capture.evidenceId);
  assert.equal(report.behavior.status, "recovered", JSON.stringify(report.behavior));
  const params = Array.from({length:8}, (_, i) => "uint32_t w" + i).join(",");
  const harness = [
    "#include <stdint.h>", "extern uint32_t transform(uint32_t,uint32_t);",
    "static uint32_t recovered(" + params + "){", report.behavior.pseudocode, "}",
    "int main(void){uint32_t v[]={0,1,18,19,0x7fffffff,0x80000000u,0xfffffff0u,0xffffffffu};",
    "for(unsigned i=0;i<8;i++)for(unsigned j=0;j<8;j++){",
    "if(recovered(v[i],v[j],0,0,0,0,0,0)!=transform(v[i],v[j]))return 1;}return 0;}",
  ];
  const check = join(root, "check.c"), exe = join(root, "check");
  await writeFile(check, harness.join("\n"));
  execFileSync("/usr/bin/clang", ["-std=c11", "-O0", check, dylib, "-o", exe]);
  execFileSync(exe);
  await rm(dylib);
  assert.deepEqual(run(root, "native-integer-behavior", runDirectory, leaf.address), report);
});
