import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const code = (body) => ({ entrypoint: "run", source: "export const run = " + body });
const verdict = (accepted) => ({ accepted, protectedPass: true });

export async function verifyProductionControls(scratch, ta) {
  const root = await mkdtemp(join(scratch, "production-controls-"));
  execFileSync("git", ["init", "--quiet", root]);
  function call(args, expected = 0, workspace = root) {
    const result = ta(["--workspace", workspace, ...args]);
    assert.equal(result.status, expected, result.stderr || result.error?.message || result.stdout);
    return expected === 2 ? result.stderr : JSON.parse(result.stdout);
  }
  async function packet(file, data) {
    const result = join(root, file + ".json");
    await writeFile(result, JSON.stringify(data));
    return result;
  }
  const beforeA = call(["improvement-init", "projector", await packet("seed-a", {
    domain: "coding", artifact: code("() => ({flag:false})"),
    cases: [{ id: "a-held", input: {kind:"task",id:12}, expected: {flag:true} }],
  })]).release.id;
  const beforeB = call(["improvement-init", "report", await packet("seed-b", {
    domain: "coding", artifact: code('() => "pending"'),
    cases: [{ id: "b-held", input: {flag:true, id:13}, expected: "ready" }],
  })]).release.id;
  const input = await packet("dev-input", { kind:"task", id:14 });
  const initialRun = call(["improvement-run", "projector", input]);
  call(["improvement-feedback", "projector", initialRun.id, await packet("observed", {
    source: "review", baseline: verdict(false), expected: {flag:true},
  })]);
  const a = call(["improvement-trial", "projector", await packet("a", {
    parent: beforeA, artifact: code('({kind}) => ({flag:kind==="task"})'), developmentRuns: [initialRun.id],
  })]);
  const b = call(["improvement-trial", "report", await packet("b", {
    parent: beforeB, artifact: code('({flag}) => flag ? "ready" : "pending"'), developmentRuns: [],
  })]);
  const specification = { group: "delivery", members: [
    { objectId: "projector", trialId: a.id }, { objectId: "report", trialId: b.id },
  ], cases: [
    { id: "independent-good", input: {kind:"task",id:15}, expected: "ready" },
    { id: "independent-protected", input: {kind:"note",id:16}, expected: "pending", protected: true },
  ] };
  const failed = await packet("wrong-composition", { ...specification, cases: [
    { id: "regression", input: {kind:"task",id:17}, expected: "pending", protected:true },
  ] });
  assert.equal(call(["improvement-group-promote", failed], 1).status, "blocked");
  assert.equal(call(["improvement-status", "projector"]).release.id, beforeA);
  const groupPlan = await packet("good-composition", specification);
  const lock = join(root, ".git", "refs", "ta", "improvement", "report.lock");
  await writeFile(lock, "", { flag: "wx" });
  try {
    assert.match(call(["improvement-group-promote", groupPlan], 2), /ledger changed/i);
    assert.equal(call(["improvement-status", "projector"]).release.id, beforeA);
    assert.equal(call(["improvement-status", "report"]).release.id, beforeB);
  } finally {
    await rm(lock);
  }
  const approved = call(["improvement-group-promote", groupPlan]);
  assert.equal(approved.status, "ready");
  const groupInput = await packet("group-run", {kind:"task",id:18});
  assert.equal(call(["improvement-group-run", "delivery", groupInput]).output, "ready");
  assert.match(call(["improvement-rollback", "report"], 2), /group/i);
  call(["improvement-group-rollback", "delivery"]);
  assert.equal(call(["improvement-group-run", "delivery", groupInput]).output, "pending");
  call(["improvement-group-restore", "delivery", approved.id]);
  assert.equal(call(["improvement-group-run", "delivery", groupInput]).output, "ready");

  const correction = await packet("correction", { source: "appeal", baseline: verdict(true), expected: {flag:false} });
  const result = call(["improvement-correct", "projector", initialRun.id, correction]);
  assert.deepEqual(result.withdrawn.map(({ objectId }) => objectId).sort(), ["projector", "report"]);
  assert.equal(call(["improvement-status", "projector"]).release.id, beforeA);
  assert.equal(call(["improvement-status", "report"]).release.id, beforeB);
  assert.equal(call(["improvement-group-run", "delivery", groupInput]).output, "pending");
  assert.match(call(["improvement-group-restore", "delivery", approved.id], 2), /withdrawn/i);
  const archived = call(["improvement-replay", "projector", initialRun.id]).receipt;
  assert.equal(archived.observation.source, "review");
  assert.equal(archived.corrections[0].source, "appeal");
  const path = join(root, "workspace.bundle");
  const portable = call(["improvement-workspace-export", path]);
  const restored = join(root, "restored");
  await mkdir(restored);
  execFileSync("git", ["init", "--quiet", restored]);
  assert.match(call(["improvement-workspace-import", path, "0".repeat(64)], 2, restored), /SHA-256/);
  assert.deepEqual(call(["improvement-workspace-import", path, portable.sha256], 0, restored).ledgers, portable.ledgers);
  assert.equal(call(["improvement-group-run", "delivery", groupInput], 0, restored).output, "pending");
  assert.match(call(["improvement-group-restore", "delivery", approved.id], 2, restored), /withdrawn/i);
  const contract = call(["improvement-domain", "data-quality"]);
  const dataQuality = { schemaVersion: 1, checks: [{ id: "amount", field: "amount", kind: "range", min: 0, max: 1000 }] };
  const startData = await packet("data-spec", { domain: "data-quality", artifact: dataQuality,
    cases: [{ id: "bound", input: { amount: 1200 }, expected: { valid: false, failures: ["amount"] }, protected: true }] });
  call(["improvement-init", "data-check", startData]);
  const checked = call(["improvement-run", "data-check", await packet("data-input", { amount: -1 })]);
  assert.deepEqual(checked.baseline.output, { valid: false, failures: ["amount"] });
  const cases = [{ id: "repeated", input: { amount: 10 }, expected: { valid: true, failures: [] } }];
  const cached = call(["improvement-evaluate-batch", await packet("cache-batch", { domain:"data-quality", artifact:dataQuality,
    batches: ["1", "1", "2"].map((digest) => ({ cases, sourceSha256: digest.repeat(64) })) })]);
  const cache = cached.evaluations.map(({ cache }) => cache);
  assert.deepEqual(cache, ["miss", "hit", "miss"]);

  const oracle = await packet("oracle", { version: 1, domain: "coding",
    reference: code('({known}) => known ? "known" : "unknown"'),
    suite: [{id:"known", input:{known:true,id:1}, expected:"known"}],
    challenge: [{id:"unknown", input:{known:false,id:2}, expected:"unknown"}],
    mutants: [{id:"false-certainty", artifact:code('() => "known"')}] });
  const auditor = call(["improvement-audit", oracle], 1);
  assert.deepEqual(auditor.missed, ["false-certainty"]);
  return {
    group: { isolatedRegressionRejected: true, atomicConflictPreservedBoth: true,
      reviewedCorrection: result.correction.source, withdrawn: result.withdrawn, portableRestore: true },
    evaluator: { caughtByChallenge: auditor.missed, suiteBlocked: auditor.status === "blocked" },
    extension: { contract, output: checked.baseline.output },
    cache,
  };
}
