import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

export async function verifyReviewQuery(directory, call) {
  const object = "supplier-intake";
  const rule = field => ({ id: field, field, kind: "required" });
  const policy = field => ({ schemaVersion: 1, checks: [rule("source"), rule(field)] });
  const outcome = failures => ({ valid: !failures.length, failures });
  let files = 0;
  async function save(value) {
    const path = join(directory, "supplier-input-" + ++files + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  }
  const spec = { domain: "data-quality", profile: "production", gate: { minPairs: 1, minAgeMs: 0 },
    artifact: policy("account"), cases: [
      { id: "all-fields", input: { source: "archived-full", account: 1, region: 3 }, expected: outcome([]), protected: true },
      { id: "correct-error", input: { source: "archived-missing", account: 9 }, expected: outcome(["region"]) }
    ] };
  const seed = call(["improvement-init", object, await save(spec)]).release;
  const known = call(["improvement-run", object, await save({ source: "accepted", account: 2, region: 2 })]);
  call(["improvement-feedback", object, known.id, await save({ source: "reviewer", expected: outcome([]),
    baseline: { accepted: true, protectedPass: true } })]);
  const selected = { source: "cheap", account: 5 };
  const manifest = { schemaVersion: 1, candidates: [{ id: "require-region", artifact: policy("region") }],
    pool: [{ id: "expensive", input: { source: "expensive", region: 7 }, cost: 10 },
      { id: "cheap", input: selected, cost: 1 }], maxExecutions: 8 };
  const query = call(["improvement-query", object, await save(manifest)]);
  assert.equal(query.report.selection.status, "review");
  assert.equal(query.report.selection.selected.id, "cheap");
  assert.equal(query.report.selection.work.knownExecutions, 2);
  assert.equal(query.report.selection.work.poolExecutions, 2);
  assert.deepEqual(JSON.parse(await readFile(join(query.runDirectory, "sample.json"), "utf8")), selected);
  const scoped = [object, query.runDirectory, query.receiptSha256];
  const replay = call(["improvement-query-replay", ...scoped]);
  assert.deepEqual(replay.report, query.report);
  const expected = outcome(["region"]);
  const review = call(["improvement-query-review", ...scoped, await save({ schemaVersion: 1, sampleId: "cheap", expected })]);
  assert.equal(review.status, "one-consistent");
  assert.deepEqual(review.survivors, ["require-region"]);
  const outside = call(["improvement-query-review", ...scoped, await save({ schemaVersion: 1, sampleId: "cheap", expected: outcome(["other"]) })]);
  assert.equal(outside.status, "none-consistent");
  assert.equal(call(["improvement-status", object]).release.id, seed.id);
  const run = call(["improvement-run-once", object, "supplier-cheap", join(query.runDirectory, "sample.json")]);
  call(["improvement-feedback", object, run.id, await save({ source: "independent-reviewer", expected,
    baseline: { accepted: false, protectedPass: true } })]);
  const trial = call(["improvement-query-propose", ...scoped, run.id]);
  assert.equal(trial.status, "ready");
  assert.deepEqual(trial.developmentRuns, [known.id, run.id]);
  assert.deepEqual(trial.search.reviewQuery, {
    receiptSha256: query.receiptSha256, runId: run.id, expectedSha256: review.expectedSha256
  });
  assert.equal(call(["improvement-query-propose", ...scoped, run.id]).id, trial.id);
  assert.equal(call(["improvement-status", object]).release.id, seed.id);
  const rollout = call(["improvement-stage", object, trial.id, await save({ schemaVersion: 1, minRuns: 1, maxFailedRuns: 0,
    maxElapsedP95Ms: 30000, maxAgeMs: 300000 })]);
  const pairedFeedback = await save({ source: "independent-reviewer", expected,
    baseline: { accepted: false, protectedPass: true }, candidate: { accepted: true, protectedPass: true } });
  const repeated = call(["improvement-shadow", object, rollout.rolloutId, "supplier-repeated",
    await save({ ...selected, unrelatedNote: "same reviewed input" })]).run;
  call(["improvement-feedback", object, repeated.id, pairedFeedback]);
  assert.match(call(["improvement-promote", object, trial.id], 2), /independent/i);
  const pair = call(["improvement-shadow", object, rollout.rolloutId, "supplier-shadow", await save({ source: "independent", account: 8 })]).run;
  call(["improvement-feedback", object, pair.id, pairedFeedback]);
  const promoted = call(["improvement-promote", object, trial.id]).release;
  assert.equal(promoted.parent, seed.id);
  assert.equal(call(["improvement-rollback", object]).release.id, seed.id);
  assert.equal(call(["improvement-restore", object, promoted.id]).release.id, promoted.id);
  return { querySha256: query.receiptSha256, budget: manifest.maxExecutions, work: query.report.selection.work,
    archiveName: basename(query.runDirectory), objectId: object, reviewedRunId: run.id, trialId: trial.id,
    activeReleaseId: promoted.id, parentReleaseId: seed.id,
    reviewStatus: review.status, outsideStatus: outside.status, consumedReviews: trial.developmentRuns.length,
    rejectedRepeatedQualification: true, promoted: true, rolledBack: true };
}
