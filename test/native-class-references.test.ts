import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, unlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureArtifact } from "../src/artifact-capture.ts";
import { readNativeReferences } from "../src/native-references.ts";
import { observeNativeLanguages } from "../src/native-language.ts";
import { imagePointerReader } from "../src/native-language-pointers.ts";
import type { ObjcClass } from "../src/native-language-objc.ts";

test("classic rebases may end on a complete opcode at the exact stream limit", () => {
  const bytes = Buffer.alloc(0x220);
  function segment(offset: number, name: string, fileOffset: number, fileSize: number) {
    bytes.write(name, offset + 8, "ascii");
    bytes.writeBigUInt64LE(BigInt(fileOffset), offset + 40);
    bytes.writeBigUInt64LE(BigInt(fileSize), offset + 48);
    return { value: 0x19, byteOffset: offset, sizeBytes: 72 };
  }
  const commands = [segment(32, "__DATA", 0x100, 0x80), segment(104, "__LINKEDIT", 0x200, 0x20),
    { value: 0x80000022, byteOffset: 176, sizeBytes: 48 }];
  bytes.writeUInt32LE(0x200, 184);
  bytes.writeBigUInt64LE(0x100001080n, 0x108);
  function reader(stream: number[]) {
    bytes.writeUInt32LE(stream.length, 188);
    Buffer.from(stream).copy(bytes, 0x200);
    return imagePointerReader(bytes, commands);
  }
  // The macOS linker can finish with DO_REBASE_IMM_TIMES instead of zero padding.
  const aligned = [0x11, 0x20, 0x08, 0x51, 0x41, 0x41, 0x41, 0x51];
  assert.equal(reader(aligned)(0x108), 0x100001080);
  assert.equal(reader([...aligned, 0, 0])(0x108), 0x100001080);
  assert.throws(() => reader([...aligned, 0, 0x51]), /classic rebase stream/);
  assert.throws(() => reader([0x11, 0x20, 0x80]), /Unterminated classic rebase integer/);
});

test("queries immediate local superclasses by file identity after removing the program", { skip: process.platform !== "darwin" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "ta-class-references-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "canvas");
  const source = join(dir, "canvas.m");
  await writeFile(source, `#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#include <stdio.h>
__attribute__((objc_root_class)) @interface CanvasPaint @end
@implementation CanvasPaint @end
@interface CanvasInk : CanvasPaint @end
@implementation CanvasInk @end
@interface CanvasTint : CanvasInk @end
@implementation CanvasTint @end
@interface CanvasWash : CanvasPaint @end
@implementation CanvasWash @end
@interface CanvasPage : NSObject @end
@implementation CanvasPage @end
int main(void) {
  const char *names[] = {"CanvasPaint", "CanvasInk", "CanvasTint", "CanvasWash", "CanvasPage"};
  for (int i = 0; i < 5; ++i) {
    Class c = objc_getClass(names[i]);
    if (!c) return 2;
    Class parent = class_getSuperclass(c);
    printf("%s %s\\n", names[i], parent ? class_getName(parent) : "-");
  }
}
`);
  execFileSync("xcrun", ["clang", source, "-framework", "Foundation", "-o", path]);
  execFileSync("xcrun", ["strip", "-x", path]);
  const { runDirectory } = await captureArtifact(dir, "inspect-native-languages", path);
  const inventory = await readNativeReferences(runDirectory);
  const runtime = execFileSync(path, { encoding: "utf8" }).trim().split("\n").map(row => row.split(" "));
  await unlink(path);

  const report = JSON.parse(await readFile(join(runDirectory, "evidence.json"), "utf8")).observation;
  const classes = new Map<string, ObjcClass>(report.objcClasses.map((c: ObjcClass) => [c.name, c]));
  assert.deepEqual([...classes.keys()].sort(), runtime.map(([name]) => name).sort());
  const edges = inventory.references.filter(row => row.kind === "objc-superclass");
  const known = runtime.filter(([, parent]) => classes.has(parent));
  assert.equal(known.length, 3);
  assert.equal(edges.length, known.length);
  for (const [name, parent] of runtime) {
    const child = classes.get(name)!;
    const origin = "file:" + child.descriptorByteOffset;
    const outgoing = (await readNativeReferences(runDirectory, "from", origin)).references.filter(row => row.kind === "objc-superclass");
    const target = classes.get(parent);
    if (!target) {
      assert.deepEqual(outgoing, []);
      assert.equal(child.superclassStatus, parent === "-" ? "root" : "unresolved");
      continue;
    }
    const destination = "file:" + target.descriptorByteOffset;
    assert.equal(outgoing.length, 1);
    assert.equal(outgoing[0].to, destination);
    assert.equal(outgoing[0].evidence.pointerByteOffset, child.descriptorByteOffset + 8);
    assert.equal(outgoing[0].evidence.label, parent);
    const incoming = (await readNativeReferences(runDirectory, "to", destination)).references;
    assert.deepEqual(incoming.filter(row => row.kind === "objc-superclass" && row.from === origin), outgoing);
  }

  execFileSync("xcrun", ["clang", source, "-framework", "Foundation", "-Wl,-no_fixup_chains", "-o", path]);
  const bytes = await readFile(path);
  const original = observeNativeLanguages(bytes);
  const ink = original.objcClasses.find(c => c.name === "CanvasInk");
  const tint = original.objcClasses.find(c => c.name === "CanvasTint");
  assert.ok(ink && tint, original.reason ?? "Expected both local class descriptors.");
  for (const next of [ink, tint]) {
    const damaged = Buffer.from(bytes);
    bytes.copy(damaged, ink.descriptorByteOffset + 8, next.classListByteOffset, next.classListByteOffset + 8);
    const observation = observeNativeLanguages(damaged);
    assert.match(observation.reason ?? "", /cyclic/i);
    const cycle = observation.objcClasses.filter(c => c.name === ink.name || (next === tint && c.name === tint.name));
    assert.ok(cycle.every(c => c.superclassStatus === "unresolved" && !c.superclassReference));
    assert.equal(observation.objcClasses.find(c => c.name === "CanvasWash")?.superclass, "CanvasPaint");
  }
});
