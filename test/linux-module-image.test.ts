import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync, zstdCompressSync } from "node:zlib";
import { captureArtifact, readArtifactCapture } from "../src/artifact-capture.ts";
import { sameImprovementCohort } from "../src/improvement-identity.ts";
import { validateLearningCohorts } from "../src/improvement-learning-cohort.ts";
import { inspectModuleImage } from "../src/linux-module-image.ts";
import { moduleElf } from "./fixtures/linux-module.ts";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const inspect = (bytes: Buffer, limit = 4096, signal?: AbortSignal) => inspectModuleImage(bytes, limit, digest(bytes), signal);
const { bytes: elf, start } = moduleElf(Buffer.from("name=check\0license=Dual MIT/GPL\0"));
const skipFrame = Buffer.from("502a4d1803000000616263", "hex");

test("raw and compressed module captures preserve file identity and share a single qualification cohort", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-module-capture-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const inputs = [];
  for (const [format, bytes] of [["none", elf], ["gzip", gzipSync(elf)], ["zstd", zstdCompressSync(elf)]] as const) {
    const target = join(root, "same-name");
    await writeFile(target, bytes);
    const saved = await captureArtifact(root, "inspect-linux-module", target);
    await rm(target);
    const moved = join(root, format);
    await rename(saved.runDirectory, moved);
    const { capture, evidence } = await readArtifactCapture(moved);
    assert.equal(capture.artifact.sha256, digest(bytes));
    assert.deepEqual(evidence.observation.moduleImage, { compression: format, bytes: elf.length, sha256: digest(elf) });
    assert.deepEqual(evidence.observation.entries[0], { key: "name", value: "check", byteOffset: start, sizeBytes: 11 });
    inputs.push({ source: "artifact", evidence, capture });
  }
  const sample = (id: string, input: unknown) => ({ id, input });
  const round = (a, b) => [{ kind: "coding" as const, candidates: {}, developmentCases: [sample("dev", a)], cases: [sample("new", b)] }];
  const fileOnly = { id: "original", input: {}, provenance: { artifactSha256: digest(elf) } };
  for (const a of inputs) {
    assert.equal(sameImprovementCohort(sample("a", a), fileOnly, "coding"), true);
    for (const b of inputs) {
      assert.equal(sameImprovementCohort(sample("a", a), sample("b", b), "coding"), true);
      assert.throws(() => validateLearningCohorts(round(a, b)), /cohort reused: new/);
    }
  }
  const other = { source: "artifact", evidence: { capability: "inspect-artifact", artifactSha256: digest(elf) } };
  assert.throws(() => validateLearningCohorts(round(other, inputs[1])), /cohort/);
  assert.throws(() => validateLearningCohorts(round(inputs[1], other)), /cohort/);
  assert.doesNotThrow(() => validateLearningCohorts(round(other, { ...other, name: "legacy-view" })));
  assert.doesNotThrow(() => validateLearningCohorts(round(inputs[0], { ...other, evidence: { artifactSha256: digest(Buffer.from("different")) } })));
});

test("module decoding checks concatenated members, stream padding, headers and output bounds", async () => {
  const gzip = gzipSync(elf);
  const zstd = zstdCompressSync(elf);
  for (const bytes of [Buffer.concat([gzip, Buffer.alloc(4)]), Buffer.concat([skipFrame, zstd, skipFrame]),
    ...[gzipSync, zstdCompressSync].map((pack) => Buffer.concat([pack(elf.subarray(0, 30)), pack(elf.subarray(30))]))]) {
    const observation = await inspect(bytes);
    assert.equal(observation.status, "observed");
    assert.equal(observation.moduleImage.sha256, digest(elf));
  }
  for (const bytes of [gzip.subarray(0, -1), Buffer.concat([gzip, Buffer.from([0, 65])]),
    zstd.subarray(0, -1), Buffer.concat([zstd, skipFrame.subarray(0, 5)]), Buffer.concat([zstd, zstd.subarray(0, 1)])]) {
    const observation = await inspect(bytes);
    assert.equal(observation.status, "partial");
    assert.equal(observation.moduleImage.sha256, null);
  }
  for (const bytes of [gzip, zstd]) {
    assert.equal((await inspect(bytes, elf.length - 1)).moduleImage.sha256, null);
    await assert.rejects(inspect(bytes, 4096, AbortSignal.abort()), { name: "AbortError" });
  }
});

test("XZ availability and successful decoding are distinguishable from incomplete reads", async () => {
  // xz -c -1 applied to the exact ELF fixture above.
  const xz = Buffer.from("/Td6WFoAAATm1rRGBMB5vAIhARAAAAAAAAAAABVWTS3gATsAcV0AP5FFhGg9hiYAvjui1ebTPMw6W8S8wEUHfNvreXh9QbVCZIDbPuImf5wcJDX9O0IWq4xy/6SMo0vq2uGj99IOljUXCjlFw2kmYSGpjifiNxIpGvmbD/KsWZf5MpiE5n/Auy8o/cIXqCr9pGMb7GNV7wAAAAAAWLhOD9/xkr0AAZUBvAIAANFfvuexxGf7AgAAAAAEWVo=", "base64");
  const valid = await inspect(xz);
  if (spawnSync("xz", ["--version"]).error?.code === "ENOENT") {
    assert.equal(valid.status, "partial");
    assert.match(valid.reason, /unavailable/);
  } else {
    assert.deepEqual(valid.moduleImage, { compression: "xz", bytes: elf.length, sha256: digest(elf) });
    assert.equal(valid.status, "observed");
    for (const result of [await inspect(xz, elf.length - 1), await inspect(xz.subarray(0, -1))]) {
      assert.equal(result.status, "partial");
      assert.equal(result.moduleImage.sha256, null);
    }
  }
});
