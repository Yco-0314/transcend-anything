import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { observeNativeLanguages } from "../src/native-language.ts";

test("recovers an x86_64 class with an absolute category-merged method list", {
  skip: process.platform !== "darwin",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "ta-objc-merged-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "Palette.h"), `#import <Foundation/Foundation.h>
@interface Palette : NSObject
- (int)red;
@end
@interface SoftPalette : Palette
- (int)blue;
@end
`);
  await writeFile(join(dir, "paint.m"), `#import "Palette.h"
@implementation Palette
- (int)red { return 3; }
@end
@implementation SoftPalette
- (int)blue { return 7; }
@end
int main(void) { return 0; }
`);
  await writeFile(join(dir, "more.m"), `#import "Palette.h"
@interface SoftPalette (More)
- (int)green;
@end
@implementation SoftPalette (More)
- (int)green { return 5; }
@end
`);
  execFileSync("xcrun", ["clang", "-arch", "x86_64", "-fobjc-arc", "paint.m", "more.m", "-framework", "Foundation", "-o", "palette"], { cwd: dir });
  const toolOptions = { cwd: dir, encoding: "utf8" as const };
  const sections = execFileSync("xcrun", ["otool", "-l", "palette"], toolOptions);
  const classes = execFileSync("xcrun", ["otool", "-ovV", "palette"], toolOptions);
  const range = /sectname __objc_data\s+segname __DATA\s+addr (0x[\da-f]+)\s+size (0x[\da-f]+)/i.exec(sections);
  const list = /name\s+0x[\da-f]+ SoftPalette\s+baseMethods\s+(0x[\da-f]+)/i.exec(classes);
  assert.ok(range && list);
  const address = Number(list[1]);
  if (address < Number(range[1]) || address >= Number(range[1]) + Number(range[2])) {
    t.skip("This linker placed the category's instance method list in a different section.");
    return;
  }
  const bytes = await readFile(join(dir, "palette"));
  const language = observeNativeLanguages(bytes);
  const child = language.objcClasses.find(c => c.name === "SoftPalette");
  assert.ok(child, "the linked category preserves the class and its local superclass");
  assert.equal(child.superclass, "Palette");
  assert.deepEqual(child.methods.map(m => m.selector).sort(), ["blue", "green"]);
  const header = Math.min(...child.methods.map(m => m.recordByteOffset)) - 8;
  assert.equal(bytes.readUInt32LE(header), 24);
  assert.equal(bytes.readUInt32LE(header + 4), 2);
  for (const [at, value] of [[header, 0x8000000c], [header + 4, 0], [header + 4, 0xffffffff]]) {
    const damaged = Buffer.from(bytes);
    damaged.writeUInt32LE(value, at);
    const result = observeNativeLanguages(damaged);
    assert.equal(result.objcClasses.some(c => c.name === "SoftPalette"), false);
    assert.ok(result.objcClasses.some(c => c.name === "Palette"));
    assert.equal(result.status, "partial");
  }
  const damaged = Buffer.from(bytes);
  const entry = child.methods[0].recordByteOffset;
  // Preserve the chain links and redirect the implementation into the selector string.
  damaged.writeUInt32LE(bytes.readUInt32LE(entry), entry + 16);
  const redirected = observeNativeLanguages(damaged);
  assert.equal(redirected.objcClasses.some(c => c.name === "SoftPalette"), false);
  assert.match(redirected.reason ?? "", /outside a code section/);
});
