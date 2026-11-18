import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { test } from "node:test";

import { captureArtifact, enrollArtifact, readArtifactCapture } from "../src/artifact-capture.ts";
import { initializeImprovement, replayImprovement, runImprovement } from "../src/improvement.ts";
import { listImprovementObjects } from "../src/improvement-store.ts";
import { compareArtifactCapture, replayArtifactComparison } from "../src/artifact-comparison.ts";
import { elfWithReadOnlyData } from "./fixtures/elf.ts";

test("a portable backup restores Git history and replays raw evidence without source files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-portable-backup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const restored = join(root, "restored");
  const target = join(root, "subject");
  await mkdir(target);
  for (const workspace of [source, restored]) execFileSync("git", ["init", "--quiet", workspace]);
  await writeFile(join(target, "entry.js"), 'import "./item.js";\n');
  await writeFile(join(target, "item.js"), "export const item = true;\n");
  const capture = await captureArtifact(source, "analyze-javascript-application", target);
  const originalEvidence = await readFile(join(capture.runDirectory, "evidence.json"));
  await writeFile(join(source, "runs", "unrelated.txt"), "excluded");
  await initializeImprovement(source, "route", { domain: "workflow", artifact: { rules: [], defaultQueue: "main" },
    cases: [{ id: "case", input: {}, expected: { queue: "main" } }] });
  const run = await runImprovement(source, "route", { topic: "order" });

  const { exportImprovementBackup, importImprovementBackup } = await import("../src/improvement-backup.ts");
  const path = join(root, "backup.ta");
  const saved = await exportImprovementBackup(source, path);
  await rm(source, { recursive: true });
  await rm(target, { recursive: true });
  await assert.rejects(importImprovementBackup(restored, path, "0".repeat(64)), /SHA-256/i);
  assert.deepEqual(await listImprovementObjects(restored), []);
  await assert.rejects(readFile(join(restored, "runs", basename(capture.runDirectory), "evidence.json")), { code: "ENOENT" });

  const bin = join(root, "git-crash-bin");
  await mkdir(bin);
  await writeFile(join(bin, "git"), [
    "#!/bin/sh",
    'for arg in "$@"; do',
    '  if [ "$arg" = fetch ]; then kill -KILL "$PPID"; exit 99; fi',
    "done",
    'exec "$TA_BACKUP_REAL_GIT" "$@"',
    "",
  ].join("\n"), { mode: 0o700 });
  const realGit = execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim();
  const module = new URL("../src/improvement-backup.ts", import.meta.url).href;
  const interrupted = spawnSync(process.execPath, ["--input-type=module", "-e",
    "const { importImprovementBackup } = await import(process.argv[1]); await importImprovementBackup(...process.argv.slice(2));",
    module, restored, path, saved.sha256], {
    encoding: "utf8",
    env: { ...process.env, PATH: bin + delimiter + process.env.PATH, TA_BACKUP_REAL_GIT: realGit },
  });
  assert.equal(interrupted.signal, "SIGKILL", interrupted.stderr || interrupted.error?.message);
  const restoredCapture = join(restored, "runs", basename(capture.runDirectory));
  assert.deepEqual(await readFile(join(restoredCapture, "evidence.json")), originalEvidence);
  assert.deepEqual(await listImprovementObjects(restored), []);
  const restoredBackup = await importImprovementBackup(restored, path, saved.sha256);
  assert.deepEqual(restoredBackup.ledgers, saved.ledgers);
  assert.deepEqual(await readFile(join(restoredCapture, "evidence.json")), originalEvidence);
  assert.deepEqual((await readArtifactCapture(restoredCapture)).capture, capture.capture);
  assert.equal((await replayImprovement(restored, "route", run.id)).reproduced, true);
  await assert.rejects(readFile(join(restored, "runs", "unrelated.txt")), { code: "ENOENT" });
  assert.deepEqual((await importImprovementBackup(restored, path, saved.sha256)).ledgers, saved.ledgers);
});

test("capture-only backups preserve sealed artifact comparison reports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-portable-artifact-backup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const restored = join(root, "restored");
  const artifact = join(root, "local.o");
  const claims = join(root, "claims.json");
  for (const workspace of [source, restored]) execFileSync("git", ["init", "--quiet", workspace]);
  await writeFile(artifact, elfWithReadOnlyData);
  await writeFile(claims, JSON.stringify({ version: 1, claims: [{ id: "data", section: ".rodata", sizeBytes: 4 }] }));
  await enrollArtifact(source, "inspect-native-sections", artifact);
  const capture = await captureArtifact(source, "inspect-native-sections", artifact);
  const comparison = await compareArtifactCapture(source, capture.runDirectory, claims);
  const { exportImprovementBackup, importImprovementBackup } = await import("../src/improvement-backup.ts");
  const path = join(root, "capture-only.ta");
  const saved = await exportImprovementBackup(source, path);
  assert.deepEqual(saved.ledgers, {});
  await rm(source, { recursive: true });
  await rm(artifact);
  await rm(claims);
  const result = await importImprovementBackup(restored, path, saved.sha256);
  assert.equal(result.archives.length, 2);
  const replay = await replayArtifactComparison(join(restored, "runs", basename(comparison.runDirectory)));
  assert.deepEqual(replay.report, comparison.report);
  await assert.rejects(readFile(join(restored, "runs", ".artifact-enrollment")), { code: "ENOENT" });
});
