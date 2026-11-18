import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { test } from "node:test";
import { exportImprovementBackup, importImprovementBackup } from "../src/improvement-backup.ts";
import { initializeImprovement, observeImprovement, runImprovement } from "../src/improvement.ts";
import { digestImprovement, listImprovementObjects } from "../src/improvement-store.ts";
import { proposeImprovementQuery, replayImprovementQuery, runImprovementQuery } from "../src/improvement-review-query.ts";

async function fixture(root: string) {
  const source = join(root, "source");
  const restored = join(root, "restored");
  for (const path of [source, restored]) execFileSync("git", ["init", "-q", path]);
  const file = join(root, "manifest.json");
  const parent = { source: "export const run = x => x", entrypoint: "run" };
  const after = { source: "export const run = x => x + 1", entrypoint: "run" };
  await initializeImprovement(source, "add", { domain: "coding", artifact: parent, cases: [{ id: "seed", input: 0, expected: 1 }] });
  const manifest = { schemaVersion: 1, candidates: [{ id: "increment", artifact: after }],
    pool: [{ id: "chosen", input: 2, cost: 1 }], maxExecutions: 8 };
  await writeFile(file, JSON.stringify(manifest));
  const query = await runImprovementQuery(source, "add", file);
  const run = await runImprovement(source, "add", 2);
  await observeImprovement(source, "add", run.id, { source: "operator", expected: 3, baseline: { accepted: false, protectedPass: true } });
  const trial = await proposeImprovementQuery(source, "add", query.runDirectory, query.receiptSha256, run.id);
  assert.equal(trial.status, "ready");
  await writeFile(file, JSON.stringify({ ...manifest, pool: [{ id: "unused", input: 3, cost: 1 }] }));
  const noSample = await runImprovementQuery(source, "add", file);
  assert.equal(noSample.report.selection.selected, null);
  return { source, restored, query, noSample, run, trial };
}

test("portable backup restores selected and unselected queries without executing candidate code", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-query-backup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { source, restored, query, noSample, run, trial } = await fixture(root);
  const target = join(root, "portable.ta");
  const backup = await exportImprovementBackup(source, target);
  assert.ok(backup.archives.includes(basename(query.runDirectory)));
  assert.ok(backup.archives.includes(basename(noSample.runDirectory)));
  await rm(source, { recursive: true });
  const monitor = join(root, "no-candidate.mjs");
  await writeFile(monitor, `import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
const guard = fn => function (file, ...args) {
  if (file === process.execPath) process.exit(65);
  return fn.call(this, file, ...args);
};
const original = child.execFile;
child.execFile = guard(original);
child.execFile[promisify.custom] = guard(original[promisify.custom]);
syncBuiltinESMExports();
`);
  const invocation = 'const {importImprovementBackup}=await import(process.argv[1]);console.log(JSON.stringify(await importImprovementBackup(...process.argv.slice(2))))';
  const result = JSON.parse(execFileSync(process.execPath, ["--import", monitor, "--input-type=module", "-e", invocation,
    new URL("../src/improvement-backup.ts", import.meta.url).href, restored, target, backup.sha256], { encoding: "utf8" }));
  assert.equal(result.reviewArchiveCoverage, "complete");
  assert.deepEqual(result.missingReviewQueries, []);
  const dir = join(restored, "runs", basename(query.runDirectory));
  assert.deepEqual((await replayImprovementQuery(restored, "add", dir, query.receiptSha256)).report, query.report);
  assert.equal((await proposeImprovementQuery(restored, "add", dir, query.receiptSha256, run.id)).id, trial.id);
  assert.deepEqual((await importImprovementBackup(restored, target, backup.sha256)).archives.sort(), backup.archives.sort());
});

test("deleted query origins and mutated sample bytes cannot produce a complete backup", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-query-backup-loss-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { source, query, noSample } = await fixture(root);
  const path = join(root, "out.ta");
  await writeFile(join(noSample.runDirectory, "sample.json"), "3");
  await assert.rejects(exportImprovementBackup(source, path), /sample/i);
  await rm(join(noSample.runDirectory, "sample.json"));
  await writeFile(join(query.runDirectory, "sample.json"), "8");
  await assert.rejects(exportImprovementBackup(source, path), /sample|digest/i);
  await rm(query.runDirectory, { recursive: true });
  await assert.rejects(exportImprovementBackup(source, path), /missing|absent/i);
  assert.ok(!(await readdir(root)).includes("out.ta"));
});

function rewriteBackup(bytes: Buffer, version: number, keep: (path: string) => boolean,
  edit?: (path: string, content: Buffer) => Buffer) {
  const prefix = Buffer.from("TA workspace backup " + version + "\n");
  const start = prefix.length + 4;
  let cursor = start + bytes.readUInt32BE(prefix.length);
  const header = JSON.parse(bytes.subarray(start, cursor).toString());
  const contents: Buffer[] = [];
  header.version = version;
  header.entries = header.entries.flatMap((entry: { path: string; bytes: number; sha256: string }) => {
    const original = bytes.subarray(cursor, cursor + entry.bytes);
    cursor += entry.bytes;
    if (!keep(entry.path)) return [];
    const content = edit?.(entry.path, original) ?? original;
    contents.push(content);
    return [{ path: entry.path, bytes: content.length, sha256: digestImprovement(content) }];
  });
  const metadata = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(metadata.length);
  return Buffer.concat([prefix, length, metadata, ...contents]);
}

test("ledger-pinned query proofs reject a trusted but incomplete or internally inconsistent v2 backup before installation", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-query-backup-proof-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { source, restored, query, noSample } = await fixture(root);
  const saved = await exportImprovementBackup(source, join(root, "ok.ta"));
  const bytes = await readFile(saved.path);
  const keepOther = (path: string) => !path.startsWith("runs/" + basename(query.runDirectory) + "/");
  const omitted = rewriteBackup(bytes, 2, keepOther);
  const changed = rewriteBackup(bytes, 2, () => true, (path, content) =>
    path.endsWith("/sample.json") ? Buffer.from("false\n") : content);
  const prefix = "runs/" + basename(noSample.runDirectory) + "/";
  const fakeReport = Buffer.from(JSON.stringify({ ...noSample.report, releaseId: "fabricated-release" }));
  const fakeReceipt = JSON.parse(await readFile(join(noSample.runDirectory, "receipt.json"), "utf8"));
  fakeReceipt.reportSha256 = digestImprovement(fakeReport);
  const forged = rewriteBackup(bytes, 2, () => true, (path, content) => {
    if (path === prefix + "report.json") return fakeReport;
    if (path === prefix + "receipt.json") return Buffer.from(JSON.stringify(fakeReceipt));
    return content;
  });
  for (const packet of [omitted, changed, forged]) {
    const path = join(root, "modified.ta");
    await writeFile(path, packet);
    await assert.rejects(importImprovementBackup(restored, path, digestImprovement(packet)), /query|sample/i);
    assert.deepEqual(await listImprovementObjects(restored), []);
    assert.ok(!(await readdir(restored)).includes("runs"));
  }
  const legacy = rewriteBackup(bytes, 1, path => path === "workspace.bundle");
  const path = join(root, "legacy.ta");
  await writeFile(path, legacy);
  const expected = [{ objectId: "add", receiptSha256: query.receiptSha256 }];
  for (let attempt = 0; attempt < 2; attempt++) {
    const restoredBackup = await importImprovementBackup(restored, path, digestImprovement(legacy));
    assert.equal(restoredBackup.reviewArchiveCoverage, "legacy-incomplete");
    assert.deepEqual(restoredBackup.missingReviewQueries, expected);
  }
  await assert.rejects(exportImprovementBackup(restored, join(root, "missing.ta")), /missing review query/i);
  const repaired = await importImprovementBackup(restored, saved.path, saved.sha256);
  assert.equal(repaired.reviewArchiveCoverage, "complete");
  assert.deepEqual(repaired.missingReviewQueries, []);
});

test("an interrupted v2 restore leaves archives available for a retry and rejects changed destinations", async t => {
  const root = await mkdtemp(join(tmpdir(), "ta-query-backup-fault-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { source, restored, query } = await fixture(root);
  const saved = await exportImprovementBackup(source, join(root, "ok.ta"));
  const bin = join(root, "fault");
  await mkdir(bin);
  const git = execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim();
  await writeFile(join(bin, "git"), [
    "#!/bin/sh",
    'for arg in "$@"; do',
    '  if [ "$arg" = update-ref ]; then',
    '    payload=$(cat)',
    '    case "$payload" in *"create refs/ta/improvement/"*) kill -KILL "$PPID"; exit 99;; esac',
    '    printf "%s\\n" "$payload" | "$TA_BACKUP_REAL_GIT" "$@"',
    '    exit $?',
    '  fi',
    'done',
    'exec "$TA_BACKUP_REAL_GIT" "$@"',
  ].join("\n"), { mode: 0o700 });
  const invocation = 'const {importImprovementBackup}=await import(process.argv[1]);await importImprovementBackup(...process.argv.slice(2))';
  const killed = spawnSync(process.execPath, ["--input-type=module", "-e", invocation,
    new URL("../src/improvement-backup.ts", import.meta.url).href, restored, saved.path, saved.sha256], {
    encoding: "utf8", env: { ...process.env, PATH: bin + delimiter + process.env.PATH, TA_BACKUP_REAL_GIT: git },
  });
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  assert.deepEqual(await listImprovementObjects(restored), []);
  const target = join(restored, "runs", basename(query.runDirectory), "sample.json");
  const sample = await readFile(target);
  await writeFile(target, "7");
  await assert.rejects(importImprovementBackup(restored, saved.path, saved.sha256), /conflict/i);
  assert.deepEqual(await listImprovementObjects(restored), []);
  await writeFile(target, sample);
  const repaired = await importImprovementBackup(restored, saved.path, saved.sha256);
  assert.equal(repaired.reviewArchiveCoverage, "complete");
  assert.deepEqual((await replayImprovementQuery(restored, "add", join(restored, "runs", basename(query.runDirectory)),
    query.receiptSha256)).report, query.report);
});
