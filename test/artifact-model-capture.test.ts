import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { artifactCapabilities, captureArtifact, readArtifactCapture } from "../src/artifact-capture.ts";

const capability = "inspect-model-artifact";
const tensorBytes = 64 * 1024 * 1024;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function sparseHeader() {
  const document = Buffer.from('{"matrix":{"dtype":"F32","shape":[16384,1024],"data_offsets":[0,67108864]}}       ');
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(document.length));
  return Buffer.concat([length, document]);
}

test("model capture reads an exact sparse-file header and replays parsed evidence without the model", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-model-capture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "sample.safetensors");
  const header = sparseHeader();
  await writeFile(target, header);
  await truncate(target, header.length + tensorBytes);
  assert.ok((await artifactCapabilities()).capabilities.some(({ id }) => id === capability));
  const saved = await captureArtifact(root, capability, target);
  assert.equal(saved.capture.schemaVersion, 2);
  assert.deepEqual(saved.capture.artifact, {
    kind: "file", name: "sample.safetensors", bytes: header.length + tensorBytes, headerBytes: header.length,
    headerSha256: sha256(header),
  });
  assert.deepEqual(await readFile(join(saved.runDirectory, "header.bin")), header);
  const moved = join(root, "moved");
  await rename(saved.runDirectory, moved);
  await rm(target);
  const checked = await readArtifactCapture(moved);
  assert.deepEqual(checked.capture, saved.capture);
  assert.equal((checked.evidence.observation as Record<string, unknown>).storageStatus, "consistent");
  await writeFile(join(moved, "header.bin"), Buffer.alloc(header.length));
  await assert.rejects(readArtifactCapture(moved), /header.*digest/i);
});

test("model evidence binds the measured file extent and rederives metadata even if JSON digests are recomputed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-model-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "sample.safetensors");
  const header = sparseHeader();
  await writeFile(target, header);
  await truncate(target, header.length + tensorBytes);
  const original = await captureArtifact(root, capability, target);
  await truncate(target, header.length + tensorBytes - 1);
  const truncated = await captureArtifact(root, capability, target);
  assert.equal(original.capture.artifact.headerSha256, truncated.capture.artifact.headerSha256);
  assert.notEqual(original.capture.evidenceId, truncated.capture.evidenceId);
  const replay = await readArtifactCapture(truncated.runDirectory);
  assert.equal((replay.evidence.observation as Record<string, unknown>).headerCoverage, "complete");
  assert.equal((replay.evidence.observation as Record<string, unknown>).storageStatus, "truncated");

  const evidencePath = join(truncated.runDirectory, "evidence.json");
  const { evidenceId: _originalId, ...packet } = JSON.parse(await readFile(evidencePath, "utf8"));
  packet.observation.storageStatus = "consistent";
  const evidenceId = "ev_" + sha256(JSON.stringify(packet, null, 2) + "\n");
  const raw = JSON.stringify({ ...packet, evidenceId }, null, 2) + "\n";
  const manifest = JSON.stringify({ ...truncated.capture, evidenceId, evidenceSha256: sha256(raw),
    evidenceBytes: Buffer.byteLength(raw) }, null, 2) + "\n";
  await writeFile(evidencePath, raw);
  await writeFile(join(truncated.runDirectory, "capture.json"), manifest);
  await writeFile(join(truncated.runDirectory, "capture.sha256"), sha256(manifest) + "\n");
  await assert.rejects(readArtifactCapture(truncated.runDirectory), /model.*observation/i);
});

test("a zero-length safetensors declaration leaves trailing bytes outside the capture", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-model-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "empty-header.safetensors");
  const zeroLength = Buffer.alloc(8);
  await writeFile(target, Buffer.concat([zeroLength, Buffer.from("{trailing bytes")]));
  const saved = await captureArtifact(root, capability, target);
  assert.equal(saved.capture.artifact.headerBytes, zeroLength.length);
  assert.deepEqual(await readFile(join(saved.runDirectory, "header.bin")), zeroLength);
  const { evidence } = await readArtifactCapture(saved.runDirectory);
  assert.equal((evidence.observation as Record<string, unknown>).headerCoverage, "invalid");
});
