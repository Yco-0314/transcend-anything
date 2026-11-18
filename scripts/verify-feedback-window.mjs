import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyFeedbackWindow(directory, call) {
  const id = "daily-report";
  let files = 0;
  async function save(value) {
    const path = join(directory, "report-window-" + ++files + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  }
  const artifact = { entrypoint: "run",
    source: "export function run(rows) { return { preview: rows.slice(0, 1), items: rows.slice(1, 2) }; }" };
  const expected = rows => ({ preview: rows.slice(0, 1), items: rows.slice(1, 4) });
  const spec = { domain: "coding", artifact, profile: "production", gate: { minPairs: 1, minAgeMs: 0 }, cases: [
    { id: "empty", input: [], expected: expected([]), protected: true },
    { id: "known-page", input: [1, 2, 3, 4, 5, 6], expected: expected([1, 2, 3, 4, 5, 6]) },
  ] };
  const seed = call(["improvement-init", id, await save(spec)]).release;
  const propose = ["improvement-propose", id, "--budget", "1", "--use-feedback"];
  const blank = call(propose, 1);
  assert.equal(blank.status, "no-candidate");
  assert.equal(blank.method, "feedback-guided-windows-v1");
  assert.equal(blank.feedbackWindow.planning.probes, 0);
  const source = "report-maintainer";
  const rows = ["a", "b", "c", "d", "e", "f", "g"];
  const development = call(["improvement-run", id, await save(rows)]);
  const declined = { accepted: false, protectedPass: true };
  call(["improvement-feedback", id, development.id, await save({ source, baseline: declined, expected: expected(rows) })]);
  const trial = call(propose);
  assert.equal(trial.status, "ready");
  assert.deepEqual(trial.developmentRuns, [development.id]);
  assert.equal(trial.search.attempts.length, 1);
  assert.equal(trial.search.attempts[0].casesPassed, 1);
  const { planning } = trial.search.feedbackWindow;
  assert.equal(planning.reviewed, 1);
  assert.equal(planning.proposed, 1);
  assert.ok(planning.probes >= 1 && planning.probes <= 64);
  assert.match(trial.search.feedbackWindow.feedbackSha256, /^[a-f0-9]{64}$/u);
  const empty = "report-without-history";
  call(["improvement-init", empty, await save(spec)]);
  const untrained = call([...propose, "--learn-from", empty]);
  const ranking = untrained.search.feedbackWindow.training.ranking;
  assert.deepEqual(ranking.map(row => row.kind), ["one-more-item", "one-fewer-item", "all-items"]);
  assert.ok(ranking.every(row => row.attempts === 0));
  assert.deepEqual(untrained.artifact, trial.artifact);
  const rollout = call(["improvement-stage", id, trial.id, await save({
    schemaVersion: 1, minRuns: 1, maxFailedRuns: 0, maxElapsedP95Ms: 30000, maxAgeMs: 300000 })]);
  const shadowInput = ["one", "two", "three", "four", "five", "six"];
  const shadow = call(["improvement-shadow", id, rollout.rolloutId, "report-independent", await save(shadowInput)]).run;
  assert.deepEqual(shadow.candidate.output, expected(shadowInput));
  call(["improvement-feedback", id, shadow.id, await save({ source, baseline: declined,
    candidate: { accepted: true, protectedPass: true }, expected: expected(shadowInput) })]);
  const promoted = call(["improvement-promote", id, trial.id]).release;
  assert.equal(promoted.parent, seed.id);
  assert.equal(call(["improvement-replay", id, shadow.id]).reproduced, true);
  assert.equal(call(["improvement-rollback", id]).release.id, seed.id);
  assert.equal(call(["improvement-restore", id, promoted.id]).release.id, promoted.id);
  return { method: trial.search.method, planning: trial.search.feedbackWindow,
    candidateAttempts: trial.search.attempts.length, promoted: true, replayed: true, rolledBack: true };
}
