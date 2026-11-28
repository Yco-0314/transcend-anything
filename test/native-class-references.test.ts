import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, unlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureArtifact } from "../src/artifact-capture.ts";
import { readNativeReferences } from "../src/native-references.ts";
import { observeNativeLanguages } from "../src/native-language.ts";
import type { ObjcClass } from "../src/native-language-objc.ts";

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
  const original = observeNativeLanguages(bytes).objcClasses;
  const ink = original.find(c => c.name === "CanvasInk")!;
  const tint = original.find(c => c.name === "CanvasTint")!;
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
