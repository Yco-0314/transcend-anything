import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";

const [entry, count = "32", mode] = process.argv.slice(2);
const runsPerObject = Number(count);
assert.ok(entry && /^[1-9]\d{0,2}$/u.test(count) && runsPerObject <= 512 && (mode === undefined || mode === "--require-shadow"),
  "Usage: node scripts/verify-improvement-recovery.mjs <installed-ta/dist/cli.js> [1–512 runs per object] [--require-shadow]");
const cli = resolve(entry);
const git = execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim();
const exec = promisify(execFile);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const objects = ["routing-east", "routing-west"];
const timeout = 30_000;

function gitCommand(workspace, ...args) {
  return execFileSync(git, args, { cwd: workspace, encoding: "utf8", timeout }).trim();
}

function cliArgs(workspace, args) {
  return [cli, "--workspace", workspace, ...args];
}

async function ta(workspace, ...args) {
  const started = performance.now();
  const result = await exec(process.execPath, cliArgs(workspace, args), { encoding: "utf8", timeout });
  return { value: JSON.parse(result.stdout), elapsedMs: performance.now() - started };
}

const readStatus = async (workspace, object) => (await ta(workspace, "improvement-status", object)).value;
const run = (workspace, object, request, input) => ta(workspace, "improvement-run-once", object, request, input);

function storage(workspace) {
  const stats = Object.fromEntries(gitCommand(workspace, "count-objects", "-v").split("\n")
    .map((line) => line.split(": ")).filter((parts) => parts.length === 2));
  return { looseObjects: Number(stats.count), looseKiB: Number(stats.size), packedObjects: Number(stats["in-pack"]),
    packedKiB: Number(stats["size-pack"]), ledgerCommits: Number(gitCommand(workspace, "rev-list", "--all", "--count")) };
}

function percentiles(values) {
  const sorted = values.toSorted((left, right) => left - right);
  return Object.fromEntries([0.5, 0.95].map((p) => ["p" + (p * 100), sorted[Math.ceil(sorted.length * p) - 1]]));
}

async function configureFaults(root, workspace) {
  const bin = join(root, "faults-" + basename(workspace));
  const log = join(bin, "injected");
  await mkdir(bin);
  await writeFile(join(bin, "git"), [
    "#!/bin/sh",
    'if [ "$PWD" = "$TA_DRILL_WORKSPACE" ]; then',
    '  for arg in "$@"; do',
    '    case "$TA_DRILL_FAULT:$arg" in',
    '      enospc:hash-object)',
    '        printf "%s\\n" "enospc:hash-object" >> "$TA_DRILL_LOG"',
    '        printf "%s\\n" "fatal: unable to write Git object: No space left on device" >&2',
    "        exit 128 ;;",
    '      pre-commit:update-ref)',
    '        printf "%s\\n" "pre-commit:update-ref" >> "$TA_DRILL_LOG"',
    '        kill -KILL "$PPID"; exit 99 ;;',
    '      post-commit:update-ref)',
    '        "$TA_DRILL_REAL_GIT" "$@" || exit "$?"',
    '        printf "%s\\n" "post-commit:update-ref" >> "$TA_DRILL_LOG"',
    '        kill -KILL "$PPID"; exit 99 ;;',
    '      restore-before-fetch:fetch)',
    '        printf "%s\\n" "restore-before-fetch:fetch" >> "$TA_DRILL_LOG"',
    '        kill -KILL "$PPID"; exit 99 ;;',
    "    esac",
    "  done",
    "fi",
    'exec "$TA_DRILL_REAL_GIT" "$@"',
    "",
  ].join("\n"), { mode: 0o700 });
  return {
    invoke(fault, ...args) {
      const result = spawnSync(process.execPath, cliArgs(workspace, args), {
        encoding: "utf8", timeout,
        env: { ...process.env, PATH: bin + delimiter + process.env.PATH, TA_DRILL_REAL_GIT: git,
          TA_DRILL_WORKSPACE: workspace, TA_DRILL_FAULT: fault, TA_DRILL_LOG: log },
      });
      assert.ifError(result.error);
      return result;
    },
    readLog: () => readFile(log, "utf8"),
  };
}

async function verifyShadowInterruption(root, saveInput) {
  const workspace = join(root, "shadow");
  await mkdir(workspace);
  gitCommand(workspace, "init", "--quiet");
  const object = "orders";
  const seedSpec = await saveInput("shadow-spec", { domain: "workflow",
    artifact: { defaultQueue: "review", rules: [] }, profile: "production", gate: { minPairs: 1, minAgeMs: 0 },
    cases: [{ id: "anchor", input: { topic: "account" }, expected: { queue: "review" }, protected: true },
      { id: "repair", input: { topic: "order" }, expected: { queue: "orders" } }] });
  const seed = (await ta(workspace, "improvement-init", object, seedSpec)).value.release;
  const artifact = { defaultQueue: "review", rules: [{ when: { topic: "order" }, then: { queue: "orders" } }] };
  const trialSpec = await saveInput("shadow-trial", { parent: seed.id, developmentRuns: [], artifact });
  const trial = (await ta(workspace, "improvement-trial", object, trialSpec)).value;
  assert.equal(trial.status, "ready");
  const limits = await saveInput("shadow-limits", { schemaVersion: 1,
    minRuns: 1, maxFailedRuns: 0, maxElapsedP95Ms: timeout, maxAgeMs: 300_000 });
  const rollout = (await ta(workspace, "improvement-stage", object, trial.id, limits)).value;
  const firstInput = await saveInput("shadow-first-input", { topic: "order", priority: "normal" });
  const freshInput = await saveInput("shadow-fresh-input", { topic: "order", priority: "urgent" });
  const feedback = await saveInput("shadow-feedback", { source: "controlled recovery drill",
    baseline: { accepted: false, protectedPass: true }, candidate: { accepted: true, protectedPass: true } });
  const first = (await ta(workspace, "improvement-shadow", object, rollout.rolloutId, "first", firstInput)).value;
  await ta(workspace, "improvement-feedback", object, first.run.id, feedback);
  const ready = (await ta(workspace, "improvement-rollout-status", object)).value;
  assert.equal(ready.status, "ready");
  const before = await readStatus(workspace, object);
  const faults = await configureFaults(root, workspace);
  const interrupted = faults.invoke("post-commit", "improvement-shadow", object, rollout.rolloutId, "interrupted", freshInput);
  assert.equal(interrupted.signal, "SIGKILL", interrupted.stderr);
  assert.equal(await faults.readLog(), "post-commit:update-ref\n");
  const after = await readStatus(workspace, object);
  assert.notEqual(after.ledgerId, before.ledgerId);
  assert.deepEqual(after.runs, before.runs);
  assert.equal(after.release.id, seed.id);
  let blocked;
  await assert.rejects(ta(workspace, "improvement-rollout-status", object), (error) => {
    if (error.code !== 1) return false;
    blocked = JSON.parse(error.stdout);
    return blocked.status === "blocked" && blocked.attempts.pending === 1
      && blocked.reasons.includes("unresolved-shadow-attempt");
  });
  await assert.rejects(ta(workspace, "improvement-promote", object, trial.id),
    (error) => error.code === 2 && /unresolved-shadow-attempt/u.test(error.stderr));
  assert.equal((await readStatus(workspace, object)).ledgerId, after.ledgerId);
  assert.equal((await ta(workspace, "improvement-pause", object, rollout.rolloutId)).value.phase, "paused");
  await assert.rejects(ta(workspace, "improvement-shadow", object, rollout.rolloutId, "new", freshInput),
    (error) => error.code === 2 && /paused/u.test(error.stderr));
  assert.equal((await readStatus(workspace, object)).release.id, seed.id);

  const restarted = (await ta(workspace, "improvement-stage", object, trial.id, limits)).value;
  assert.notEqual(restarted.rolloutId, rollout.rolloutId);
  const fresh = (await ta(workspace, "improvement-shadow", object, restarted.rolloutId, "fresh", freshInput)).value;
  await ta(workspace, "improvement-feedback", object, fresh.run.id, feedback);
  const applied = (await ta(workspace, "improvement-promote", object, trial.id)).value.release;
  assert.equal(applied.rolloutId, restarted.rolloutId);
  assert.match(applied.qualificationSha256, /^[a-f0-9]{64}$/u);
  assert.equal((await ta(workspace, "improvement-rollback", object)).value.release.id, seed.id);
  return { signal: interrupted.signal, originalRolloutId: rollout.rolloutId, ledgerBefore: before.ledgerId,
    ledgerAfter: after.ledgerId, blocked, activeWhileBlocked: seed.id, resumedRolloutId: restarted.rolloutId,
    promotedRelease: applied.id, qualificationSha256: applied.qualificationSha256, rolledBackTo: seed.id };
}

async function main(root) {
  const startedAt = new Date().toISOString();
  const hostLoadStart = loadavg();
  const source = join(root, "source");
  const restored = join(root, "restore");
  const artifact = join(root, "subject");
  const inputs = join(root, "inputs");
  const checkpointDirectory = join(root, "checkpoint");
  await Promise.all([source, artifact, inputs, checkpointDirectory].map((directory) => mkdir(directory)));
  gitCommand(source, "init", "--quiet");
  const cliVersion = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8", timeout }).trim();
  const saveInput = async (name, value) => {
    const path = join(inputs, name + ".json");
    await writeFile(path, JSON.stringify(value), { flag: "wx" });
    return path;
  };

  const spec = await saveInput("spec", { domain: "workflow", artifact: { defaultQueue: "review", rules: [] },
    profile: "production", gate: { minPairs: 1, minAgeMs: 0 },
    cases: [{ id: "review", input: {}, expected: { queue: "review" }, protected: true }] });
  for (const object of objects) await ta(source, "improvement-init", object, spec);
  const sizeBefore = storage(source);
  const latencies = [];
  for (let index = 0; index < runsPerObject; index++) {
    const wave = await Promise.all(objects.map(async (object) => {
      const ticket = object + "-" + index;
      const input = await saveInput(ticket, { topic: "review", orderId: ticket,
        payload: Array.from({ length: 16 }, (_, n) => digest(ticket + ":" + n)).join("") });
      return run(source, object, ticket, input);
    }));
    for (const { value, elapsedMs } of wave) {
      assert.deepEqual(value.baseline.output, { queue: "review" });
      latencies.push(elapsedMs);
    }
  }
  const sizeAfter = storage(source);
  assert.equal(sizeAfter.ledgerCommits - sizeBefore.ledgerCommits, runsPerObject * objects.length);
  assert.ok(sizeAfter.looseObjects + sizeAfter.packedObjects > sizeBefore.looseObjects + sizeBefore.packedObjects);
  const object = objects[0];
  const sharedInput = await saveInput("shared", { topic: "review", orderId: "shared" });
  const sameRequest = await Promise.all([run(source, object, "same-request", sharedInput),
    run(source, object, "same-request", sharedInput)]);
  assert.equal(sameRequest[0].value.id, sameRequest[1].value.id);
  const requests = ["different-one", "different-two"];
  const distinct = await Promise.allSettled(requests.map((request) => run(source, object, request, sharedInput)));
  assert.ok(distinct.some(({ status }) => status === "fulfilled"));
  const afterRetry = await Promise.all(requests.map(async (request, index) => {
    const result = distinct[index];
    if (result.status === "fulfilled") return result.value.value.id;
    assert.match(result.reason.stderr, /ledger changed/i);
    return (await run(source, object, request, sharedInput)).value.id;
  }));
  assert.equal(new Set(afterRetry).size, 2);
  const afterContention = await readStatus(source, object);
  assert.equal(afterContention.runs.length, runsPerObject + 3);
  for (const receipt of [sameRequest[0].value.id, ...afterRetry]) {
    assert.equal(afterContention.runs.filter(({ id }) => id === receipt).length, 1);
  }

  const faults = await configureFaults(root, source);
  const faultReceipts = {};
  for (const fault of ["enospc", "pre-commit", "post-commit"]) {
    const before = await readStatus(source, object);
    const args = ["improvement-run-once", object, fault, sharedInput];
    const failed = faults.invoke(fault, ...args);
    if (fault === "enospc") {
      assert.equal(failed.status, 2, failed.stderr);
      assert.match(failed.stderr, /No space left on device/i);
    } else {
      assert.equal(failed.signal, "SIGKILL", failed.stderr);
    }
    const interrupted = await readStatus(source, object);
    const retry = (await ta(source, ...args)).value;
    const after = await readStatus(source, object);
    if (fault === "post-commit") {
      assert.equal(interrupted.runs.length, before.runs.length + 1);
      assert.notEqual(interrupted.ledgerId, before.ledgerId);
      assert.equal(interrupted.runs.at(-1).id, retry.id);
      assert.equal(after.ledgerId, interrupted.ledgerId);
    } else {
      assert.equal(interrupted.ledgerId, before.ledgerId);
      assert.deepEqual(interrupted.runs, before.runs);
      assert.notEqual(after.ledgerId, interrupted.ledgerId);
    }
    assert.equal(after.runs.length, before.runs.length + 1);
    faultReceipts[fault] = { exitCode: failed.status, signal: failed.signal, ledgerBefore: before.ledgerId,
      ledgerAfterFault: interrupted.ledgerId, ledgerAfterRetry: after.ledgerId, retryReceiptId: retry.id };
  }
  assert.equal(await faults.readLog(), "enospc:hash-object\npre-commit:update-ref\npost-commit:update-ref\n");

  await writeFile(join(artifact, "entry.js"), 'import "./worker.js";\n');
  await writeFile(join(artifact, "worker.js"), "export const answer = 42;\n");
  const captured = (await ta(source, "artifact-capture", "analyze-javascript-application", artifact)).value;
  const atCheckpoint = Object.fromEntries(await Promise.all(objects.map(async (name) => [name, await readStatus(source, name)])));
  const backupPath = join(checkpointDirectory, "snapshot.ta");
  const { value: backup, elapsedMs: backupMs } = await ta(source, "improvement-backup", backupPath);
  const checkpointAt = new Date().toISOString();
  assert.deepEqual(backup.ledgers, Object.fromEntries(objects.map((name) => [name, atCheckpoint[name].ledgerId])));
  const postCheckpoint = await Promise.all(objects.map(async (name) => ({ object: name,
    receipt: (await run(source, name, "after-checkpoint", sharedInput)).value.id })));

  const disasterAt = new Date().toISOString();
  const startRecovery = performance.now();
  await Promise.all([rm(source, { recursive: true }), rm(artifact, { recursive: true }), mkdir(restored)]);
  gitCommand(restored, "init", "--quiet");
  const restoreFault = await configureFaults(root, restored);
  const interruptedRestore = restoreFault.invoke("restore-before-fetch", "improvement-backup-restore", backupPath, backup.sha256);
  assert.equal(interruptedRestore.signal, "SIGKILL", interruptedRestore.stderr);
  assert.equal(await restoreFault.readLog(), "restore-before-fetch:fetch\n");
  assert.equal(gitCommand(restored, "for-each-ref", "refs/ta/improvement/"), "");
  const { value: recovered, elapsedMs: importMs } = await ta(restored, "improvement-backup-restore", backupPath, backup.sha256);
  assert.deepEqual(recovered.ledgers, backup.ledgers);
  const recoveredReceipts = {};
  for (const name of objects) {
    const restoredStatus = await readStatus(restored, name);
    assert.deepEqual(restoredStatus, atCheckpoint[name]);
    const recent = restoredStatus.runs.at(-1).id;
    assert.equal((await ta(restored, "improvement-replay", name, recent)).value.reproduced, true);
    assert.ok(!restoredStatus.runs.some(({ id }) => id === postCheckpoint.find(({ object }) => object === name).receipt));
    recoveredReceipts[name] = { count: restoredStatus.runs.length, replayed: recent, activeRelease: restoredStatus.release.id };
  }
  const archiveName = basename(captured.runDirectory);
  assert.ok(recovered.archives.includes(archiveName));
  const replayed = (await ta(restored, "artifact-replay", join(restored, "runs", archiveName))).value;
  assert.deepEqual(replayed.capture, captured.capture);
  gitCommand(restored, "fsck", "--full", "--no-reflogs");
  const verifiedRecoveryMs = performance.now() - startRecovery;

  const damaged = join(checkpointDirectory, "damaged.ta");
  await copyFile(backupPath, damaged);
  const openCopy = await open(damaged, "r+");
  try {
    const changed = Buffer.alloc(1);
    await openCopy.read(changed, 0, 1, backup.bytes - 1);
    changed[0] ^= 0xff;
    await openCopy.write(changed, 0, 1, backup.bytes - 1);
  } finally {
    await openCopy.close();
  }
  const rejected = join(root, "rejected");
  await mkdir(rejected);
  gitCommand(rejected, "init", "--quiet");
  await assert.rejects(ta(rejected, "improvement-backup-restore", damaged, backup.sha256),
    (error) => error.code === 2 && /SHA-256/i.test(error.stderr));
  assert.equal(gitCommand(rejected, "for-each-ref", "refs/ta/improvement/"), "");
  await assert.rejects(ta(rejected, "artifact-replay", join(rejected, "runs", archiveName)), { code: 2 });
  const shadowInterruption = mode === "--require-shadow" ? await verifyShadowInterruption(root, saveInput) : null;

  return { schemaVersion: 1, passed: true, drillId: randomUUID(), startedAt, completedAt: new Date().toISOString(),
    environment: { platform: process.platform, arch: process.arch, node: process.version,
      git: gitCommand(restored, "--version"), cpuAvailable: availableParallelism(), cliVersion, cliSha256: digest(await readFile(cli)),
      execution: atCheckpoint[objects[0]].currentExecution },
    fixture: { synthetic: true, objects, runsPerObject, concurrentWorkers: objects.length, payloadBytesPerRun: 1024,
      failureInjection: "isolated Git subprocess shim", recovery: "fresh Git store on the same host" },
    load: { hostLoadStart, hostLoadEnd: loadavg(),
      before: sizeBefore, after: sizeAfter, completed: latencies.length, latencyMs: percentiles(latencies),
      sameRequestReceipt: sameRequest[0].value.id, distinctRequestReceipts: afterRetry,
      distinctRequestConflicts: distinct.filter(({ status }) => status === "rejected").length },
    faults: faultReceipts, shadowInterruption,
    checkpoint: { sha256: backup.sha256, bytes: backup.bytes, ledgers: backup.ledgers, backupMs, checkpointAt },
    recovery: { disasterAt, importMs, verifiedRecoveryMs, checkpointAgeMs: Date.parse(disasterAt) - Date.parse(checkpointAt),
      postCheckpointReceiptsNotRecovered: postCheckpoint, recoveredReceipts, sealedEvidenceId: captured.capture.evidenceId,
      interruptedRestoreSignal: interruptedRestore.signal, gitFsckPassed: true, damagedBackupRejected: true } };
}

const root = await realpath(await mkdtemp(join(tmpdir(), "ta-recovery-drill-")));
try {
  console.log(JSON.stringify(await main(root), null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
