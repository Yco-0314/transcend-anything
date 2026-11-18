import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { observeElf } from "../src/artifact-elf.ts";
import { artifactCapabilities, captureArtifact, readArtifactCapture } from "../src/artifact-capture.ts";
import { elfWithNonzeroUnwind, elfWithUnwind } from "./fixtures/elf-unwind.ts";

const capability = "inspect-elf-unwind-ranges";

test("CIE and FDE records expose pcrel function ranges and exact file locations", () => {
  const result = observeElf(elfWithNonzeroUnwind(), capability);
  assert.equal(result.status, "observed");
  assert.deepEqual(result.ehFrame, { byteOffset: 176, sizeBytes: 88 });
  assert.deepEqual(result.cies, [{ index: 0, version: 1, augmentation: "zR", codeAlignment: 1,
    dataAlignment: -8, returnAddressRegister: 16, pointerEncoding: 27, instructionBytes: 7,
    byteOffset: 176, sizeBytes: 24 }]);
  assert.deepEqual(result.ranges, [
    { index: 0, start: "0x1020", end: "0x102f", size: "15", cieIndex: 0, byteOffset: 200, sizeBytes: 32 },
    { index: 1, start: "0x1050", end: "0x1070", size: "32", cieIndex: 0, byteOffset: 232, sizeBytes: 32 },
  ]);
  assert.equal(result.discardedRanges, 0);
});

test("zero encoded FDE locations remain explicitly awaiting relocation", () => {
  const result = observeElf(elfWithUnwind(), capability);
  assert.equal(result.status, "observed");
  assert.equal(result.cies?.length, 1);
  assert.deepEqual(result.ranges, []);
  assert.equal(result.discardedRanges, 2);
});

test("an impossible frame length produces a partial observation", () => {
  const bytes = elfWithNonzeroUnwind();
  bytes.writeUInt32LE(0x7fffffff, 176);
  const result = observeElf(bytes, capability);
  assert.equal(result.status, "partial");
  assert.match(String(result.reason), /frame|length|truncated/i);
  assert.deepEqual(result.ranges, []);
});

test("unwind evidence is listed, captured and replayed without the source", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-elf-unwind-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.ok((await artifactCapabilities()).capabilities.some(({ id }) => id === capability));
  const target = join(root, "unwind.o");
  await writeFile(target, elfWithNonzeroUnwind());
  const saved = await captureArtifact(root, capability, target);
  await rm(target);
  const replayed = await readArtifactCapture(saved.runDirectory);
  assert.equal(replayed.raw, saved.raw);
  assert.equal(JSON.parse(replayed.raw).observation.ranges.length, 2);
});
