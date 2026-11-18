import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyRequiredFields(directory, call) {
  const object = "inventory-required-fields";
  const field = (id, name) => ({ id, field: name, kind: "required" });
  const source = field("source-required", "source");
  const serial = field("serial-required", "serial");
  const region = field("region-required", "region");
  const quantity = { id: "positive-quantity", field: "quantity", kind: "range", min: 1 };
  const outcome = failures => ({ valid: failures.length === 0, failures });
  const declarations = { schemaVersion: 1, checks: [serial, region] };
  let count = 0;
  async function save(value) {
    const path = join(directory, "inventory-spec-" + ++count + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  }
  const spec = { domain: "data-quality", profile: "production", gate: { minPairs: 1, minAgeMs: 0 },
    artifact: { schemaVersion: 1, checks: [source, serial, quantity] }, cases: [
      { id: "protected-range", input: { source: "archived", serial: 12, region: 11, quantity: 0 },
        expected: outcome(["positive-quantity"]), protected: true },
      { id: "missing-region", input: { source: "archived-gap", quantity: 22, serial: 3 }, expected: outcome(["region-required"]) }
    ] };
  const seed = call(["improvement-init", object, await save(spec)]).release;
  const propose = ["improvement-propose", object, "--budget", "1", "--required-fields", await save(declarations)];
  const blank = call(propose, 1);
  assert.equal(blank.status, "no-candidate");
  assert.equal(blank.requiredFields.planning.reviewedInputs, 0);
  assert.equal(blank.requiredFields.planning.fieldInspections, 0);
  assert.equal(blank.requiredFields.planning.candidateExecutions, 0);
  const accepted = { accepted: true, protectedPass: true };
  const rejected = { accepted: false, protectedPass: true };
  const acceptedRun = call(["improvement-run", object, await save({ source: "complete", serial: 11, region: "west", quantity: 9 })]);
  call(["improvement-feedback", object, acceptedRun.id, await save({ source: "inventory-reviewer", expected: outcome([]), baseline: accepted })]);
  const correction = await save({ source: "correction", quantity: 23 });
  const review = call(["improvement-run", object, correction]);
  const expected = outcome(["region-required"]);
  call(["improvement-feedback", object, review.id, await save({ source: "inventory-reviewer", expected, baseline: rejected })]);
  const trial = call(propose);
  assert.equal(trial.status, "ready");
  assert.deepEqual(trial.artifact.checks, [source, quantity, region]);
  assert.deepEqual(trial.developmentRuns, [acceptedRun.id, review.id]);
  assert.equal(trial.search.method, "corrected-required-fields-v1");
  assert.equal(trial.search.attempts.length, 1);
  assert.equal(trial.search.attempts[0].casesPassed, 2);
  const metadata = trial.search.requiredFields;
  assert.deepEqual(metadata.declarations, declarations);
  assert.match(metadata.allowlistSha256, /^[a-f0-9]{64}$/u);
  assert.match(metadata.feedbackSha256, /^[a-f0-9]{64}$/u);
  const { cpuMicros, ...work } = metadata.planning;
  assert.ok(Number.isSafeInteger(cpuMicros) && cpuMicros >= 0);
  assert.deepEqual(work, { declaredChecks: 2, reviewedInputs: 2, fieldInspections: 4, candidateExecutions: 2, proposed: 1 });
  assert.equal(call(["improvement-status", object]).release.id, seed.id);
  const rollout = call(["improvement-stage", object, trial.id, await save({
    schemaVersion: 1, minRuns: 1, maxFailedRuns: 0, maxElapsedP95Ms: 30000, maxAgeMs: 300000 })]);
  const shadow = call(["improvement-shadow", object, rollout.rolloutId, "inventory-independent", await save({
    source: "qualification", serial: 37, quantity: 17 })]).run;
  assert.deepEqual(shadow.baseline.output, outcome([]));
  assert.deepEqual(shadow.candidate.output, expected);
  const inconsistentReview = await save({ source: "inventory-reviewer", expected, baseline: rejected, candidate: rejected });
  call(["improvement-feedback", object, shadow.id, inconsistentReview], 2);
  call(["improvement-feedback", object, shadow.id, await save({ source: "inventory-reviewer", expected,
    baseline: rejected, candidate: accepted })]);
  const promoted = call(["improvement-promote", object, trial.id]).release;
  assert.equal(promoted.parent, seed.id);
  assert.equal(call(["improvement-replay", object, shadow.id]).reproduced, true);
  assert.equal(call(["improvement-rollback", object]).release.id, seed.id);
  assert.equal(call(["improvement-restore", object, promoted.id]).release.id, promoted.id);
  return { method: trial.search.method, planning: metadata.planning, consumedReviews: trial.developmentRuns.length,
    inconsistentReviewRejected: true, promoted: true, replayed: true, rolledBack: true };
}
