import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const [previousPath, previousSha, candidatePath, candidateSha, ...extra] = process.argv.slice(2);
assert.ok(previousPath && previousSha && candidatePath && candidateSha && extra.length === 0,
  "Pass <previous.tgz> <previous-sha256> <candidate.tgz> <candidate-sha256>.");
const packages = [
  { path: resolve(previousPath), sha256: previousSha },
  { path: resolve(candidatePath), sha256: candidateSha },
];
for (const artifact of packages) {
  assert.match(artifact.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(hash(await readFile(artifact.path)), artifact.sha256, "Unexpected package SHA-256.");
}
assert.notEqual(previousSha, candidateSha, "Supply two distinct tested packages.");

const scratch = await mkdtemp(join(tmpdir(), "ta-public-release-upgrade-"));
const object = "routing";
const start = performance.now();
const snapshot = join(scratch, "previous.ta");
try {
  async function json(name, value) {
    const path = join(scratch, name + ".json");
    await writeFile(path, JSON.stringify(value), { flag: "wx" });
    return path;
  }

  async function install(artifact, name) {
    const cwd = join(scratch, name);
    await mkdir(cwd);
    execFileSync("npm", ["install", "--cache", join(cwd, "cache"), "--offline", "--ignore-scripts",
      "--no-save", "--no-audit", "--no-fund", artifact.path], { cwd, timeout: 120_000, stdio: "pipe" });
    const ta = join(cwd, "node_modules", ".bin", "ta");
    const version = execFileSync(ta, ["--version"], { cwd, encoding: "utf8", timeout: 15_000 }).trim();
    return { ta, version, sha256: artifact.sha256 };
  }

  function workspace(name) {
    const path = join(scratch, name);
    execFileSync("git", ["init", "--quiet", path], { timeout: 15_000 });
    return path;
  }

  function call({ ta }, cwd, command, args = [], expectedStatus = 0) {
    const result = spawnSync(ta, ["--workspace", cwd, command, ...args],
      { cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(result.status, expectedStatus, `${command}: ${result.error?.message ?? (result.stderr || result.stdout)}`);
    return expectedStatus === 0 ? JSON.parse(result.stdout) : result.stderr;
  }

  const [previous, candidate] = await Promise.all(packages.map((artifact, index) => install(artifact, `package-${index}`)));
  assert.notEqual(previous.version, candidate.version, "Supply two distinct package versions.");
  const source = workspace("source");
  const restored = workspace("restore with candidate");
  const rolledBack = workspace("rollback with previous");
  const expected = { queue: "orders" };
  const spec = await json("spec", { domain: "workflow", profile: "production",
    artifact: { defaultQueue: "manual", rules: [] }, gate: { minPairs: 1, minAgeMs: 0 },
    cases: [
      { id: "protected", input: { topic: "payments" }, expected: { queue: "manual" }, protected: true },
      { id: "holdout", input: { topic: "order", requestedQueue: "other" }, expected },
    ] });
  const input = await json("development", { topic: "order" });
  const pairedInput = await json("pair", { topic: "order", priority: "low" });
  const seed = call(previous, source, "improvement-init", [object, spec]).release;
  const baseline = call(previous, source, "improvement-run", [object, input]);
  const rejected = { accepted: false, protectedPass: true };
  const accepted = { accepted: true, protectedPass: true };
  const correction = await json("development feedback", { source: "upgrade rehearsal", baseline: rejected, expected });
  call(previous, source, "improvement-feedback", [object, baseline.id, correction]);
  const proposal = await json("candidate", { parent: seed.id, budget: 1, candidates: [
    { defaultQueue: "manual", rules: [{ when: { topic: "order" }, then: expected }] },
  ] });
  const trial = call(previous, source, "improvement-propose", [object, proposal]);
  assert.equal(trial.decision.status, "ready");
  const policy = await json("production rollout policy", {
    schemaVersion: 1, minRuns: 1, maxFailedRuns: 0, maxElapsedP95Ms: 30_000, maxAgeMs: 180_000,
  });
  const stage = call(previous, source, "improvement-stage", [object, trial.id, policy]);
  const paired = call(previous, source, "improvement-shadow", [object, stage.rolloutId, "upgrade:pair", pairedInput]).run;
  assert.deepEqual(paired.candidate.output, expected);
  const verdict = await json("matched feedback", { source: "upgrade rehearsal", baseline: rejected, candidate: accepted });
  call(previous, source, "improvement-feedback", [object, paired.id, verdict]);
  assert.equal(call(previous, source, "improvement-rollout-status", [object]).status, "ready");
  const issued = call(previous, source, "improvement-promote", [object, trial.id]).release;
  assert.equal(issued.rolloutId, stage.rolloutId);
  assert.match(issued.qualificationSha256, /^[a-f0-9]{64}$/u);
  const archived = call(previous, source, "improvement-run", [object, pairedInput]);
  assert.deepEqual(archived.baseline.output, expected);
  const backup = call(previous, source, "improvement-backup", [snapshot]);
  assert.equal(hash(await readFile(snapshot)), backup.sha256);
  const restoreArgs = [snapshot, backup.sha256];
  const statusArgs = [object];

  const imported = call(candidate, restored, "improvement-backup-restore", restoreArgs);
  assert.deepEqual(imported.ledgers, backup.ledgers);
  const importedStatus = call(candidate, restored, "improvement-status", statusArgs);
  assert.equal(importedStatus.release.id, issued.id);
  assert.ok(importedStatus.runs.some(({ id }) => id === archived.id));
  assert.equal(call(previous, restored, "improvement-replay", [object, archived.id]).reproduced, true);
  const requalificationRequired = importedStatus.executionStatus === "mismatch";
  if (requalificationRequired) {
    assert.match(call(candidate, restored, "improvement-run", [object, pairedInput], 2), /requalif/i);
    assert.equal(call(candidate, restored, "improvement-status", statusArgs).ledgerId, importedStatus.ledgerId);
    const requalified = call(candidate, restored, "improvement-requalify", statusArgs);
    assert.equal(requalified.release.id, issued.id);
    assert.deepEqual(requalified.qualification.checkedRuns, [paired.id]);
  }
  const newReceipt = call(candidate, restored, "improvement-run", [object, pairedInput]);
  assert.equal(newReceipt.releaseId, issued.id);
  assert.deepEqual(newReceipt.baseline.output, expected);
  assert.equal(call(candidate, restored, "improvement-replay", [object, newReceipt.id]).reproduced, true);

  const rollback = call(previous, rolledBack, "improvement-backup-restore", restoreArgs);
  assert.deepEqual(rollback.ledgers, backup.ledgers);
  const restoredOld = call(previous, rolledBack, "improvement-status", statusArgs);
  assert.equal(restoredOld.ledgerId, importedStatus.ledgerId);
  assert.equal(restoredOld.release.id, issued.id);
  assert.equal(call(previous, rolledBack, "improvement-replay", [object, archived.id]).reproduced, true);

  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version,
    previous: { version: previous.version, sha256: previous.sha256 },
    candidate: { version: candidate.version, sha256: candidate.sha256 },
    backupSha256: backup.sha256, releaseId: issued.id, rolloutId: issued.rolloutId,
    qualificationSha256: issued.qualificationSha256, oldRunId: archived.id, candidateRunId: newReceipt.id,
    requalificationRequired, preservedOldReplay: true, candidateReplay: true, rollbackReplay: true,
    elapsedMs: Math.round(performance.now() - start) }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
