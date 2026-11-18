import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const limits = { schemaVersion: 1, minRuns: 1, maxFailedRuns: 0, maxElapsedP95Ms: 30_000, maxAgeMs: 60_000 };

export async function runStagedPilotShadow(runtimeUrl, workspace, objectId, trial, requestId, input) {
  const { stageImprovement, shadowImprovement, improvementRolloutStatus } = await import(runtimeUrl("improvement-rollout"));
  const { promoteImprovement, readImprovementLedger } = await import(runtimeUrl("improvement"));
  const inputFile = join(workspace, `shadow-${trial.id}.json`);
  await writeFile(inputFile, JSON.stringify(input), { flag: "wx", mode: 0o600 });
  const stage = await stageImprovement(workspace, objectId, trial.id, limits);
  const empty = await improvementRolloutStatus(workspace, objectId);
  assert.equal(empty.parent, trial.parent);
  assert.equal(empty.status, "blocked");
  assert.ok(empty.reasons.includes("insufficient-shadow-runs"));
  await assert.rejects(promoteImprovement(workspace, objectId, trial.id), /rollout|shadow|matched feedback/iu);
  assert.equal((await readImprovementLedger(workspace, objectId)).state.active, trial.parent);
  const { run, attemptId } = await shadowImprovement(workspace, objectId, stage.rolloutId, requestId, inputFile);
  const health = await improvementRolloutStatus(workspace, objectId);
  assert.equal(run.releaseId, trial.parent);
  assert.equal(health.phase, "shadow");
  assert.equal(health.status, "ready");
  assert.equal(health.attempts.distinctSucceeded, 1);
  return { run, rollout: { stage, empty, attemptId, health } };
}
