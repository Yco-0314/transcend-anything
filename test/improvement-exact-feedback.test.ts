import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readImprovementStore, writeImprovementStore } from "../src/improvement-store.ts";

const legacy = JSON.parse(await readFile(new URL("./fixtures/improvement-exact-feedback-v1.json", import.meta.url), "utf8")).state;
const { id: shadowId, baseline, candidate, observation: legacyReview } = legacy.runs[0];
const accepted = { accepted: true, protectedPass: true };
const rejected = { accepted: false, protectedPass: true };
const expected = { valid: false, failures: ["account"] };
const swapped = { source: "operator", expected, baseline: rejected, candidate: accepted };
const correct = { source: "second-review", expected, baseline: accepted, candidate: rejected };

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ta-exact-feedback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  let n = 0;
  async function save(value: unknown) {
    const path = join(root, "input-" + ++n + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  }
  function call(code: number, command: string, ...args: string[]) {
    const result = spawnSync(process.execPath, ["src/cli.ts", "--workspace", root, command, "orders", ...args], { encoding: "utf8" });
    assert.equal(result.status, code, result.stderr || result.stdout);
    return code === 2 ? result.stderr : JSON.parse(result.stdout);
  }
  return { root, save, call };
}

test("production feedback cannot reverse a paired exact-output regression or overwrite a consistent correction", async t => {
  const { call, save } = await workspace(t);
  const seed = call(0, "improvement-init", await save({ domain: "data-quality", profile: "production",
    gate: legacy.gate, cases: legacy.cases, artifact: legacy.releases[0].artifact })).release;
  const trial = call(0, "improvement-trial", await save({ parent: seed.id, developmentRuns: [], artifact: legacy.trials[0].artifact }));
  const rollout = call(0, "improvement-stage", trial.id, await save(legacy.rollouts[0].policy));
  const run = call(0, "improvement-shadow", rollout.rolloutId, "independent", await save(legacy.runs[0].input)).run;
  assert.deepEqual(run.baseline.output, expected);
  assert.deepEqual(run.candidate.output, { valid: true, failures: [] });
  assert.match(call(2, "improvement-feedback", run.id, await save(swapped)), /exact-output/i);
  assert.equal(call(0, "improvement-status").runs[0].feedbackRecorded, false);
  call(0, "improvement-feedback", run.id, await save(correct));
  assert.match(call(2, "improvement-correct", run.id, await save(swapped)), /exact-output/i);
  assert.match(call(2, "improvement-promote", trial.id), /did not improve/i);
  assert.equal(call(0, "improvement-status").release.id, seed.id);
});

test("the authentic previously promoted bad release remains inspectable and correctable but cannot run, restore, or requalify", async t => {
  const { root, call, save } = await workspace(t);
  await writeImprovementStore(root, "orders", legacy);
  const [seed, bad] = legacy.releases;
  const status = call(0, "improvement-status");
  assert.deepEqual(status.feedbackConflicts.map(x => x.runId), [shadowId]);
  assert.deepEqual(status.blockedByFeedback, [bad.id]);
  const health = call(1, "improvement-health", await save({ schemaVersion: 1, windowRuns: 8, minRuns: 1,
    maxFailedRuns: 0, maxExecutionP95Ms: 2000 }));
  assert.ok(health.reasons.includes("conflicting-feedback"), JSON.stringify(health.reasons));
  assert.ok(!health.reasons.includes("execution-requalification-required"));
  const want = new RegExp("exact-output.*" + shadowId, "i");
  assert.match(call(2, "improvement-run", await save({ account: "x", region: "y" })), want);
  assert.match(call(2, "improvement-restore", bad.id), want);
  assert.match(call(2, "improvement-requalify", bad.id), want);
  const fixed = call(0, "improvement-correct", shadowId, await save(correct));
  assert.deepEqual(fixed.reactivated, [{ objectId: "orders", releaseId: seed.id }]);
  assert.deepEqual(fixed.withdrawn.map(x => x.releaseId), [bad.id]);
  assert.deepEqual(call(0, "improvement-status").feedbackConflicts ?? [], []);
  assert.match(call(2, "improvement-restore", bad.id), /withdrawn/i);
  const { state } = await readImprovementStore(root, "orders");
  assert.deepEqual(state.runs[0].observation, legacyReview);
  assert.equal(state.runs[0].corrections.length, 1);
  assert.deepEqual(state.runs[0].baseline, baseline);
  assert.deepEqual(state.runs[0].candidate, candidate);
});

test("a grandfathered ready trial with a bad independent review is blocked before runtime or rollout freshness checks", async t => {
  const { root, call } = await workspace(t);
  const pending = structuredClone(legacy);
  pending.active = pending.releases[0].id;
  pending.releases.pop();
  await writeImprovementStore(root, "orders", pending);
  assert.match(call(2, "improvement-promote", pending.trials[0].id), new RegExp("exact-output.*" + shadowId, "i"));
  assert.equal(call(0, "improvement-status").release.id, pending.active);
});

test("outcome-only native reviews and downstream subjective judgements remain usable; an explicit exact gate requires labels", async t => {
  const { call, save } = await workspace(t);
  call(0, "improvement-init", await save({ domain: "data-quality", artifact: legacy.releases[0].artifact, cases: legacy.cases }));
  const run = call(0, "improvement-run", await save({ account: 1 }));
  call(0, "improvement-feedback", run.id, await save({ source: "human", baseline: rejected }));
  const policy = { domain: "workflow", artifact: { defaultQueue: "manual", rules: [] }, cases: [
    { id: "ticket", input: { topic: "issue" }, expected: { queue: "manual" } }] };
  for (const exact of [false, true]) {
    const separate = await workspace(t);
    separate.call(0, "improvement-init", await separate.save({ ...policy,
      gate: { minPairs: 1, minAgeMs: 0, ...(exact ? { feedbackBasis: "exact-output" } : {}) } }));
    const receipt = separate.call(0, "improvement-run", await separate.save({ topic: "independent" }));
    const noLabel = { source: "reviewer", baseline: rejected };
    const sameOutput = { ...noLabel, expected: { queue: "manual" } };
    if (exact) {
      assert.match(separate.call(2, "improvement-feedback", receipt.id, await separate.save(noLabel)), /exact-output.*expected/i);
      assert.match(separate.call(2, "improvement-feedback", receipt.id, await separate.save(sameOutput)), /exact-output/i);
      separate.call(0, "improvement-feedback", receipt.id, await separate.save({ ...sameOutput, baseline: { accepted: true, protectedPass: false } }));
    } else {
      separate.call(0, "improvement-feedback", receipt.id, await separate.save(sameOutput));
    }
  }
});

test("a reviewed quality label can be corrected but cannot silently be turned into an unlabelled verdict", async t => {
  const { call, save } = await workspace(t);
  call(0, "improvement-init", await save({ domain: "data-quality", artifact: legacy.releases[0].artifact, cases: legacy.cases }));
  const run = call(0, "improvement-run", await save({ region: "west" }));
  call(0, "improvement-feedback", run.id, await save({ source: "first-review", expected, baseline: accepted }));
  assert.match(call(2, "improvement-correct", run.id, await save({ source: "changed", baseline: rejected })), /exact-output.*expected/i);
  const alternative = { valid: true, failures: [] };
  call(0, "improvement-correct", run.id, await save({ source: "second-review", baseline: rejected, expected: alternative }));
  assert.deepEqual(call(0, "improvement-status").feedbackConflicts ?? [], []);
  assert.deepEqual(call(0, "improvement-next").development[0].expected, alternative);
});

test("an exact gate distinguishes returned null from failure and respects object and array comparison semantics", async t => {
  const { call, save } = await workspace(t);
  const artifact = { entrypoint: "run", source: "export function run(x) { if (x.fail) throw Error('invalid'); return x.result; }" };
  call(0, "improvement-init", await save({ domain: "coding", gate: { minPairs: 1, minAgeMs: 0, feedbackBasis: "exact-output" },
    artifact, cases: [{ id: "seed", input: { result: 5 }, expected: 5 }] }));
  const nullRun = call(0, "improvement-run", await save({ result: null }));
  call(0, "improvement-feedback", nullRun.id, await save({ source: "operator", expected: null, baseline: accepted }));
  const failed = call(0, "improvement-run", await save({ fail: true }));
  assert.equal(failed.baseline.status, "failed");
  call(0, "improvement-feedback", failed.id, await save({ source: "operator", expected: null,
    baseline: { accepted: false, protectedPass: false } }));
  const record = call(0, "improvement-run", await save({ result: { code: 8, items: [1, 2] } }));
  call(0, "improvement-feedback", record.id, await save({ source: "operator", expected: { items: [1, 2], code: 8 }, baseline: accepted }));
  assert.match(call(2, "improvement-correct", record.id, await save({ source: "operator",
    expected: { items: [2, 1], code: 8 }, baseline: accepted })), /exact-output/i);
});

test("withdrawing a disputed exact label revokes its release and excludes the run until independently relabelled", async t => {
  const { root, call, save } = await workspace(t);
  await writeImprovementStore(root, "orders", legacy);
  const withdrawal = { source: "reviewer", note: "Archived target disputed; no replacement available.", withdrawExpected: true };
  assert.match(call(2, "improvement-correct", shadowId, await save({ ...withdrawal, expected })), /invalid/i);
  const result = call(0, "improvement-correct", shadowId, await save(withdrawal));
  assert.deepEqual(result.reactivated, [{ objectId: "orders", releaseId: legacy.releases[0].id }]);
  const status = call(0, "improvement-status");
  assert.deepEqual(status.withdrawnFeedbackRuns, [shadowId]);
  assert.deepEqual(status.feedbackConflicts ?? [], []);
  assert.deepEqual(call(0, "improvement-next").development, []);
  assert.match(call(2, "improvement-correct", shadowId, await save({ source: "new review", baseline: rejected, candidate: accepted })), /exact-output.*expected/i);
  call(0, "improvement-correct", shadowId, await save(correct));
  assert.deepEqual(call(0, "improvement-status").withdrawnFeedbackRuns ?? [], []);
  assert.match(call(2, "improvement-restore", legacy.releases[1].id), /withdrawn/i);
  const { state } = await readImprovementStore(root, "orders");
  assert.deepEqual(state.runs[0].observation, legacyReview);
  assert.equal(state.runs[0].corrections.length, 2);
});

test("a staged candidate needs fresh independent qualification after its only review is withdrawn", async t => {
  const { call, save } = await workspace(t);
  const seed = call(0, "improvement-init", await save({ domain: "data-quality", profile: "production",
    gate: legacy.gate, cases: legacy.cases, artifact: legacy.releases[0].artifact })).release;
  const trial = call(0, "improvement-trial", await save({ parent: seed.id, developmentRuns: [], artifact: legacy.trials[0].artifact }));
  const rollout = call(0, "improvement-stage", trial.id, await save(legacy.rollouts[0].policy));
  const first = call(0, "improvement-shadow", rollout.rolloutId, "independent-1", await save({ account: 1 })).run;
  const repair = { source: "human", expected: { valid: false, failures: ["region"] }, baseline: rejected, candidate: accepted };
  const withdraw = { source: "review", withdrawExpected: true };
  assert.match(call(2, "improvement-feedback", first.id, await save(withdraw)), /withdraw/i);
  call(0, "improvement-feedback", first.id, await save(repair));
  call(0, "improvement-correct", first.id, await save(withdraw));
  assert.match(call(2, "improvement-promote", trial.id), /independent/i);
  const second = call(0, "improvement-shadow", rollout.rolloutId, "independent-2", await save({ account: 2 })).run;
  call(0, "improvement-feedback", second.id, await save(repair));
  const release = call(0, "improvement-promote", trial.id);
  assert.deepEqual(release.release.qualificationRuns, [second.id]);
});

test("exact verdicts use the durable JSON representation of signed zero in a nested caller expectation", async t => {
  const { root, call, save } = await workspace(t);
  call(0, "improvement-init", await save({ domain: "coding", gate: { minPairs: 1, minAgeMs: 0, feedbackBasis: "exact-output" },
    artifact: { entrypoint: "run", source: "export function run(value) { return value; }" },
    cases: [{ id: "seed", input: 1, expected: 1 }] }));
  const run = call(0, "improvement-run", await save({ values: [0] }));
  const feedback = join(root, "signed-zero.json");
  await writeFile(feedback, '{"source":"review","expected":{"values":[-0]},"baseline":{"accepted":false,"protectedPass":true}}');
  assert.match(call(2, "improvement-feedback", run.id, feedback), /exact-output/i);
  await writeFile(feedback, '{"source":"review","expected":{"values":[-0]},"baseline":{"accepted":true,"protectedPass":true}}');
  call(0, "improvement-feedback", run.id, feedback);
  assert.deepEqual(call(0, "improvement-status").feedbackConflicts ?? [], []);
});
