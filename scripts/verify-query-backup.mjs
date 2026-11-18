import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function verifyQueryBackup(workspace, query, runTa) {
  const root = await mkdtemp(join(tmpdir(), "ta-query-backup-"));
  const restored = join(root, "restored");
  const bundle = join(root, "workspace.backup");
  function call(ws, args, expected = 0) {
    const response = runTa(["--workspace", ws, ...args]);
    assert.equal(response.status, expected, response.stderr || response.error?.message || response.stdout);
    return expected === 2 ? response.stderr : JSON.parse(response.stdout);
  }
  try {
    const backup = call(workspace, ["improvement-backup", bundle]);
    assert.ok(backup.archives.includes(query.archiveName));
    assert.equal(backup.reviewArchiveCoverage, "complete");
    await mkdir(restored);
    execFileSync("git", ["init", "-q", restored]);
    const restore = ["improvement-backup-restore", bundle, backup.sha256];
    const recovery = call(restored, restore);
    assert.equal(recovery.reviewArchiveCoverage, "complete");
    assert.deepEqual(recovery.missingReviewQueries, []);
    assert.deepEqual(call(restored, restore), recovery);
    const id = query.objectId;
    const archived = join(restored, "runs", query.archiveName);
    const replay = ["improvement-query-replay", id, archived, query.querySha256];
    const historic = call(restored, replay);
    assert.equal(historic.receiptSha256, query.querySha256);
    assert.equal(call(restored, ["improvement-status", id]).release.id, query.activeReleaseId);
    const replacement = join(root, "corrected-label.json");
    await writeFile(replacement, JSON.stringify({ source: "second-reviewer", baseline: { accepted: true, protectedPass: true },
      expected: { valid: true, failures: [] } }));
    call(restored, ["improvement-correct", id, query.reviewedRunId, replacement]);
    const changed = call(restored, ["improvement-status", id]);
    assert.equal(changed.release.id, query.parentReleaseId);
    assert.ok(changed.invalidatedTrials.includes(query.trialId));
    assert.match(call(restored, ["improvement-restore", id, query.activeReleaseId], 2), /withdrawn/i);
    assert.deepEqual(call(restored, replay), historic);
    assert.equal(call(workspace, ["improvement-status", id]).release.id, query.activeReleaseId);
    return { coverage: recovery.reviewArchiveCoverage, copiedManually: false, retryVerified: true, correctedReleaseWithdrawn: true };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
