import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { captureArtifact } from "../src/artifact-capture.ts";
import { readNativeReferences } from "../src/native-references.ts";
import { elfWithFunctionReferences } from "./fixtures/elf-symbols.ts";

test("a named ELF relocation has the same record in both directions and retains its addend", async t => {
  const dir = await mkdtemp(join(tmpdir(), "ta-xrefs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bytes, relocationOffset } = elfWithFunctionReferences();
  const path = join(dir, "sample.o");
  await writeFile(path, bytes);
  const capture = await captureArtifact(dir, "inspect-elf-symbols", path);
  await rm(path);
  const incoming = await readNativeReferences(capture.runDirectory, "to", "symbol:2:2");
  const outgoing = await readNativeReferences(capture.runDirectory, "from", "file:" + relocationOffset);
  assert.deepEqual(incoming.references, outgoing.references);
  assert.equal(incoming.references.length, 1);
  assert.equal(incoming.references[0].kind, "elf-relocation");
  assert.equal(incoming.references[0].evidence.addend, "-4");
  assert.equal(incoming.evidenceId, capture.capture.evidenceId);
  await assert.rejects(readNativeReferences(capture.runDirectory, "to", "2"), /coordinate/i);
});
