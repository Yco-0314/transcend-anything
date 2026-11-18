import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { writeLocalArchive } from "../src/local-archive.ts";

test("local archives publish one completed directory and remove aborted pending output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-local-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = await writeLocalArchive(root, "trial", { "result.json": "{}\n" });
  assert.match(basename(directory), /^trial-/u);
  assert.equal(await readFile(join(directory, "result.json"), "utf8"), "{}\n");
  await assert.rejects(writeLocalArchive(root, "trial", { "result.json": "discard" }, AbortSignal.abort()),
    { name: "AbortError" });
  await assert.rejects(writeLocalArchive(root, "trial", { "../other": "discard" }), /file name/u);
  await assert.rejects(writeLocalArchive(root, "../outside", { "result.json": "discard" }), /prefix/u);
  await assert.rejects(writeLocalArchive(root, "trial", {
    "valid.json": Buffer.alloc(1024 * 1024),
    "invalid.json": undefined as unknown as Buffer,
  }), { code: "ERR_INVALID_ARG_TYPE" });
  assert.deepEqual(await readdir(join(root, "runs")), [basename(directory)]);
});

test("local archives reject a runs symlink without writing to the destination", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-local-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const destination = join(root, "destination");
  await mkdir(destination);
  await symlink(destination, join(root, "runs"), "dir");
  await assert.rejects(writeLocalArchive(root, "trial", { "result.json": "{}\n" }), /regular directory/u);
  assert.deepEqual(await readdir(destination), []);
});
