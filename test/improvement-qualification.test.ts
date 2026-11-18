import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import * as improvement from "../src/improvement.ts";
import { writeImprovementStore } from "../src/improvement-store.ts";

async function workspace(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "ta-improvement-qualification-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", path]);
  return path;
}

const verdict = (accepted: boolean) => ({ accepted, protectedPass: true });
const paired = { source: "reviewer", baseline: verdict(false), candidate: verdict(true) };
const code = (fn: string) => ({ entrypoint: "run", source: "export const run = " + fn });
const objectId = "projector";
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const rolloutLimits = { schemaVersion: 1, minRuns: 1, maxFailedRuns: 0, maxElapsedP95Ms: 30_000, maxAgeMs: 60_000 };

function call(path: string, args: string[], status = 0) {
  const result = spawnSync(process.execPath, [cli, "--workspace", path, ...args], { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, status, result.error?.message || result.stderr || result.stdout);
  return status === 2 ? result.stderr : JSON.parse(result.stdout);
}

async function stageRouting(path: string) {
  const seed = await improvement.initializeImprovement(path, objectId, {
    profile: "production", domain: "workflow", artifact: { rules: [], defaultQueue: "general" },
    gate: { minPairs: 1, minAgeMs: 0 },
    cases: [
      { id: "guard", input: { topic: "account" }, expected: { queue: "general" }, protected: true },
      { id: "repair", input: { topic: "order" }, expected: { queue: "orders" } },
    ],
  });
  const trial = await improvement.trialImprovement(path, objectId, { parent: seed.release.id, developmentRuns: [],
    artifact: { rules: [{ when: { topic: "order" }, then: { queue: "orders" } }], defaultQueue: "general" } });
  const limits = join(path, "limits.json");
  const input = join(path, "ticket.json");
  await writeFile(limits, JSON.stringify(rolloutLimits));
  await writeFile(input, JSON.stringify({ topic: "order", priority: "normal" }));
  return { seed, trial, limits, input };
}

test("a second promotion cannot regress a previously approved independent repair", async (t) => {
  const path = await workspace(t);
  const cases = [
    { id: "suite-a", input: { kind: "suite-a" }, expected: 1 },
    { id: "suite-b", input: { kind: "suite-b" }, expected: 2 },
  ];
  const seed = await improvement.initializeImprovement(path, objectId, { domain: "coding",
    artifact: code("() => 0"), cases, gate: { minPairs: 1, minAgeMs: 0 } });
  async function stage(parent: string, fn: string, kind: string) {
    const trial = await improvement.trialImprovement(path, objectId, { parent, artifact: code(fn), developmentRuns: [] });
    assert.equal(trial.status, "ready");
    const run = await improvement.runImprovement(path, objectId, { kind }, trial.id);
    await improvement.observeImprovement(path, objectId, run.id, paired);
    return { trial, run };
  }
  const first = await stage(seed.release.id, '({kind}) => kind.endsWith("-a") ? 1 : 0', "independent-a");
  const approved = await improvement.promoteImprovement(path, objectId, first.trial.id);
  const second = await stage(approved.release.id,
    '({kind}) => kind === "suite-a" ? 1 : kind.endsWith("-b") ? 2 : 0', "independent-b");
  await assert.rejects(improvement.promoteImprovement(path, objectId, second.trial.id), /historical.*repair/i);
  assert.equal((await improvement.improvementStatus(path, objectId)).release.id, approved.release.id);
});

function observed(id: string, file: string) {
  return { facts: { provider: "rea-agents@6.9.0", sourceEvidenceId: "ev_" + id.repeat(64),
    links: [{ kind: "import", file, specifier: "./item.js", imported: "item", exported: null,
      evidence: { sha256: "f".repeat(64), byteStart: 0, byteEnd: 24 } }] }, policy: { namedReexports: true } };
}

test("changing the evidence ID cannot move the same raw observation into an independent cohort", async (t) => {
  const path = await workspace(t);
  const seed = await improvement.initializeImprovement(path, objectId, { domain: "coding", artifact: code("() => 0"),
    cases: [{ id: "suite", input: observed("a", "entry.js"), expected: 1 }], gate: { minPairs: 1, minAgeMs: 0 } });
  const trial = await improvement.trialImprovement(path, objectId,
    { parent: seed.release.id, artifact: code("() => 1"), developmentRuns: [] });
  const run = await improvement.runImprovement(path, objectId, observed("b", "entry.js"), trial.id);
  await improvement.observeImprovement(path, objectId, run.id, paired);
  await assert.rejects(improvement.promoteImprovement(path, objectId, trial.id), /independent/i);
});

test("a frozen case artifact digest excludes a different native capture of the same artifact", async (t) => {
  const path = await workspace(t);
  const artifactSha256 = "0".repeat(64);
  const seed = await improvement.initializeImprovement(path, objectId, { domain: "coding", artifact: code("() => 0"),
    cases: [{ id: "suite", input: observed("a", "entry.js"), expected: 1, provenance: { artifactSha256 } }],
    gate: { minPairs: 1, minAgeMs: 0 } });
  const trial = await improvement.trialImprovement(path, objectId,
    { parent: seed.release.id, artifact: code("() => 1"), developmentRuns: [] });
  const run = await improvement.runImprovement(path, objectId, observed("b", "elsewhere.js"), trial.id, {
    artifactSha256, evidenceSha256: "a".repeat(64), evidenceId: "ev_" + "b".repeat(64), provider: "ta-javascript@1",
  });
  await improvement.observeImprovement(path, objectId, run.id, paired);
  await assert.rejects(improvement.promoteImprovement(path, objectId, trial.id), /independent/i);
});

test("legacy releases remain readable but need an explicit qualification before runtime use", async (t) => {
  const path = await workspace(t);
  const seed = await improvement.initializeImprovement(path, objectId, { domain: "workflow",
    artifact: { rules: [], defaultQueue: "general" }, cases: [{ id: "anchor", input: {}, expected: { queue: "general" }, protected: true }] });
  const { state, id } = await improvement.readImprovementLedger(path, objectId);
  state.releases[0] = { id: seed.release.id, artifact: seed.release.artifact, parent: null, trialId: null };
  await writeImprovementStore(path, objectId, state, id);
  assert.equal((await improvement.improvementStatus(path, objectId)).release.id, seed.release.id);
  await assert.rejects(improvement.runImprovement(path, objectId, {}), /legacy.*requalif/i);
  const verified = await improvement.requalifyImprovement(path, objectId);
  assert.equal(verified.release.id, seed.release.id);
  assert.deepEqual((await improvement.runImprovement(path, objectId, {})).baseline.status, "returned");
});

test("concurrent run retries return one receipt and reject reuse for another input", async (t) => {
  const path = await workspace(t);
  await improvement.initializeImprovement(path, objectId, { domain: "workflow",
    artifact: { rules: [], defaultQueue: "general" }, cases: [{ id: "anchor", input: {}, expected: { queue: "general" } }] });
  const requestId = "review:case-42";
  const [left, right] = await Promise.all([
    improvement.runImprovement(path, objectId, { topic: "order", priority: "urgent" }, undefined, undefined, requestId),
    improvement.runImprovement(path, objectId, { priority: "urgent", topic: "order" }, undefined, undefined, requestId),
  ]);
  assert.deepEqual(left, right);
  await improvement.observeImprovement(path, objectId, left.id, { source: "reviewer", baseline: verdict(true) });
  const retry = await improvement.runImprovement(path, objectId, { topic: "order", priority: "urgent" }, undefined, undefined, requestId);
  assert.deepEqual(retry, left);
  await assert.rejects(improvement.runImprovement(path, objectId, { topic: "other" }, undefined, undefined, requestId), /request ID.*different/i);
  assert.equal((await improvement.readImprovementLedger(path, objectId)).state.runs.length, 1);
});

test("native evidence envelopes do not split a source cohort when capture metadata changes", () => {
  const artifactSha256 = "a".repeat(64);
  const capture = (name: string, id: string) => ({
    source: "artifact",
    capture: { artifact: { name, sha256: artifactSha256 }, evidenceId: "ev_" + id.repeat(64) },
    evidence: { artifactSha256, evidenceId: "ev_" + id.repeat(64), observation: { format: "elf" } },
  });
  assert.equal(improvement.sameImprovementCohort({ input: capture("old", "b") }, { input: capture("new", "c") }), true);
});

test("a native JavaScript observer and its legacy source identity cannot qualify the same files twice", () => {
  const legacy = observed("a", "entry.js");
  const native = observed("b", "entry.js");
  native.facts.provider = "ta-javascript@1";
  native.facts.links[0].evidence.byteStart = 4;
  const provenance = (artifactSha256: string, observation: typeof legacy) => ({
    artifactSha256,
    provider: observation.facts.provider,
    evidenceSha256: "f".repeat(64),
    evidenceId: observation.facts.sourceEvidenceId,
  });
  assert.equal(improvement.sameImprovementCohort(
    { input: legacy, provenance: provenance("a".repeat(64), legacy) },
    { input: native, provenance: provenance("b".repeat(64), native) }), true);
});

test("restore rejects an incompatible approved successor until it has an explicit requalification", async (t) => {
  const path = await workspace(t);
  const seed = await improvement.initializeImprovement(path, objectId, { domain: "workflow",
    artifact: { rules: [], defaultQueue: "general" }, cases: [{ id: "anchor", input: {}, expected: { queue: "orders" } }] });
  const trial = await improvement.trialImprovement(path, objectId, {
    parent: seed.release.id, artifact: { rules: [], defaultQueue: "orders" }, developmentRuns: [],
  });
  const promoted = await improvement.promoteImprovement(path, objectId, trial.id);
  const { state, id } = await improvement.readImprovementLedger(path, objectId);
  const release = state.releases.find(({ id }) => id === promoted.release.id)!;
  release.execution!.runtime = "f".repeat(64);
  state.trials[0].runtime = release.execution!.runtime;
  await writeImprovementStore(path, objectId, state, id);

  assert.equal((await improvement.improvementStatus(path, objectId)).executionStatus, "mismatch");
  await assert.rejects(improvement.runImprovement(path, objectId, {}), /runtime differs/i);
  await improvement.switchImprovement(path, objectId);
  await assert.rejects(improvement.switchImprovement(path, objectId, release.id), /runtime differs/i);
  const qualified = await improvement.requalifyImprovement(path, objectId, release.id);
  assert.equal((await improvement.improvementStatus(path, objectId)).release.id, seed.release.id);
  assert.notEqual(qualified.qualification.execution.runtime, release.execution!.runtime);
  assert.equal((await improvement.switchImprovement(path, objectId, release.id)).release.id, release.id);
});

test("a seed that fails a protected case leaves no active release", async (t) => {
  const path = await workspace(t);
  await assert.rejects(improvement.initializeImprovement(path, objectId, {
    domain: "workflow", artifact: { rules: [], defaultQueue: "general" },
    cases: [{ id: "critical-route", input: { priority: "urgent" }, expected: { queue: "urgent" }, protected: true }],
  }), /protected.*critical-route/i);
  await assert.rejects(improvement.improvementStatus(path, objectId), /not initialized/i);
});

test("workflow qualification rejects changes to metadata and an already-present order ID", async (t) => {
  const path = await workspace(t);
  const initial = { rules: [], defaultQueue: "general" };
  const repaired = { rules: [{ when: { topic: "order", hasOrderId: true }, then: { queue: "orders" } }],
    defaultQueue: "general" };
  const seed = await improvement.initializeImprovement(path, objectId, {
    domain: "workflow", artifact: initial,
    cases: [{ id: "suite-order", input: { topic: "order", orderId: "suite", requestedQueue: "sales" }, expected: { queue: "orders" } }],
    gate: { minPairs: 1, minAgeMs: 0 },
  });
  const development = await improvement.runImprovement(path, objectId, { topic: "order", orderId: "first" });
  await improvement.observeImprovement(path, objectId, development.id,
    { source: "reviewer", baseline: verdict(false), expected: { queue: "orders" } });
  const trial = await improvement.trialImprovement(path, objectId, {
    parent: seed.release.id, artifact: repaired, developmentRuns: [development.id],
  });
  const duplicate = await improvement.runImprovement(path, objectId, {
    topic: "order", orderId: "second", requestId: "claimed-independent",
    provenance: { artifactSha256: "a".repeat(64) },
  }, trial.id);
  await improvement.observeImprovement(path, objectId, duplicate.id, paired);
  await assert.rejects(improvement.promoteImprovement(path, objectId, trial.id), /independent/i);
  const malformed = await improvement.runImprovement(path, objectId,
    { topic: "order", orderId: 5, claimedIndependent: true }, trial.id);
  assert.equal(malformed.candidate?.status, "failed");
  await assert.rejects(improvement.observeImprovement(path, objectId, malformed.id, paired), /invalid improvement outcome/i);
  const { id: version, state } = await improvement.readImprovementLedger(path, objectId);
  // Simulate a release that the older evaluator approved from the reused case.
  state.runs = state.runs.filter(({ id }) => id !== malformed.id);
  const formerlyApproved = {
    id: "historical-approved", parent: seed.release.id, artifact: repaired, trialId: trial.id,
    execution: { evaluator: trial.evaluator, runtime: trial.runtime! }, qualificationRuns: [duplicate.id],
  };
  state.releases.push(formerlyApproved);
  state.active = formerlyApproved.id;
  const historical = await writeImprovementStore(path, objectId, state, version);
  assert.equal((await improvement.improvementStatus(path, objectId)).release.id, formerlyApproved.id);
  await assert.rejects(improvement.requalifyImprovement(path, objectId), /independent/i);
  // The new promotion can proceed with genuinely distinct evaluator input.
  state.releases.pop();
  state.active = seed.release.id;
  await writeImprovementStore(path, objectId, state, historical);

  const independent = await improvement.runImprovement(path, objectId,
    { topic: "order", orderId: "third", requestedQueue: "billing" }, trial.id);
  await improvement.observeImprovement(path, objectId, independent.id, paired);
  assert.equal((await improvement.promoteImprovement(path, objectId, trial.id)).release.parent, seed.release.id);
});

test("historical failing protected seed remains readable and cannot be requalified", async (t) => {
  const path = await workspace(t);
  const seed = await improvement.initializeImprovement(path, objectId, {
    domain: "workflow", artifact: { rules: [], defaultQueue: "general" },
    cases: [{ id: "critical-route", input: {}, expected: { queue: "general" }, protected: true }],
  });
  const { inputIdentity } = await import("../src/improvement-identity.ts");
  const { id, state } = await improvement.readImprovementLedger(path, objectId);
  state.releases[0].artifact = { rules: [], defaultQueue: "broken" };
  state.releases[0].seedChecksSha256 = inputIdentity([{ id: "critical-route", passed: false, protected: true }]);
  await writeImprovementStore(path, objectId, state, id);
  assert.equal((await improvement.improvementStatus(path, objectId)).release.id, seed.release.id);
  await assert.rejects(improvement.requalifyImprovement(path, objectId), /protected.*critical-route/i);
});

test("a relabeled workflow suite case stays out of development", async (t) => {
  const path = await workspace(t);
  await improvement.initializeImprovement(path, objectId, {
    domain: "workflow", artifact: { rules: [], defaultQueue: "general" },
    cases: [{ id: "suite-order", input: { topic: "order", orderId: "suite" }, expected: { queue: "orders" } }],
  });
  const run = await improvement.runImprovement(path, objectId, {
    topic: "order", orderId: "alias", caseId: "new-case", evidenceIdentity: "c".repeat(64),
  });
  await improvement.observeImprovement(path, objectId, run.id,
    { source: "reviewer", baseline: verdict(false), expected: { queue: "orders" } });
  assert.deepEqual((await improvement.nextImprovement(path, objectId)).development, []);
});

test("production profile requires protected cases and a mature paired promotion gate", async (t) => {
  const path = await workspace(t);
  const base = { profile: "production", domain: "workflow", artifact: { rules: [], defaultQueue: "general" } };
  const gate = { minPairs: 1, minAgeMs: 0 };
  const guard = { id: "anchor", input: { topic: "account" }, expected: { queue: "general" }, protected: true };
  const suite = { id: "route-order", input: { topic: "order" }, expected: { queue: "orders" } };
  await assert.rejects(improvement.initializeImprovement(path, objectId, { ...base, cases: [guard, suite] }), /production.*gate/i);
  await assert.rejects(improvement.initializeImprovement(path, objectId, { ...base, gate, cases: [suite] }), /production.*protected/i);
  const ready = await improvement.initializeImprovement(path, objectId, { ...base, gate, cases: [guard, suite] });
  assert.equal(ready.profile, "production");
  const status = await improvement.improvementStatus(path, objectId);
  assert.equal(status.profile, "production");
  assert.deepEqual(status.gate, gate);
  const candidate = { defaultQueue: "general", rules: [{ when: { topic: "order" }, then: { queue: "orders" } }] };
  const trial = await improvement.trialImprovement(path, objectId, {
    parent: ready.release.id, artifact: candidate, developmentRuns: [],
  });
  await assert.rejects(improvement.promoteImprovement(path, objectId, trial.id), /independent/i);
  const shadow = await improvement.runImprovement(path, objectId, { topic: "order", priority: "normal" }, trial.id);
  await improvement.observeImprovement(path, objectId, shadow.id, paired);
  await assert.rejects(improvement.promoteImprovement(path, objectId, trial.id), /rollout/i);

  const { id, state } = await improvement.readImprovementLedger(path, objectId);
  assert.equal(state.profile, "production");
  delete state.gate;
  await writeImprovementStore(path, objectId, state, id);
  await assert.rejects(improvement.readImprovementLedger(path, objectId), /production.*gate/i);
});

test("production activation requires fresh observed shadow execution and reproducible paired outputs", async (t) => {
  const path = await workspace(t);
  const { seed, trial, limits, input } = await stageRouting(path);
  const staged = call(path, ["improvement-stage", objectId, trial.id, limits]);
  assert.equal(staged.parent, seed.release.id);
  assert.equal(call(path, ["improvement-rollout-status", objectId], 1).reasons[0], "insufficient-shadow-runs");
  const args = ["improvement-shadow", objectId, staged.rolloutId, "ticket:01", input];
  const shadow = call(path, args);
  assert.deepEqual(call(path, args), shadow);
  await improvement.observeImprovement(path, objectId, shadow.run.id, paired);
  assert.equal(call(path, ["improvement-rollout-status", objectId]).attempts.succeeded, 1);
  assert.equal((await improvement.improvementStatus(path, objectId)).release.id, seed.release.id);

  const { id, state } = await improvement.readImprovementLedger(path, objectId);
  const run = state.runs.find(({ id }) => id === shadow.run.id)!;
  const real = run.candidate!;
  run.candidate = { status: "returned", output: { queue: "bogus" }, elapsedMs: 0 };
  const mutated = await writeImprovementStore(path, objectId, state, id);
  await assert.rejects(improvement.promoteImprovement(path, objectId, trial.id), /did not reproduce/i);
  assert.equal((await improvement.improvementStatus(path, objectId)).ledgerId, mutated);
  run.candidate = real;
  await writeImprovementStore(path, objectId, state, mutated);
  const { release } = await improvement.promoteImprovement(path, objectId, trial.id);
  assert.equal(release.rolloutId, staged.rolloutId);
  assert.match(release.qualificationSha256!, /^[a-f0-9]{64}$/u);
  assert.equal(call(path, ["improvement-rollout-status", objectId]).phase, "activated");
  assert.equal((await improvement.switchImprovement(path, objectId)).release.id, seed.release.id);
});

test("a failed shadow is observable and pausing blocks further shadow runs", async (t) => {
  const path = await workspace(t);
  const { seed, trial, limits } = await stageRouting(path);
  const staged = call(path, ["improvement-stage", objectId, trial.id, limits]);
  const broken = join(path, "missing.json");
  assert.match(call(path, ["improvement-shadow", objectId, staged.rolloutId, "ticket:02", broken], 2), /ENOENT/i);
  const health = call(path, ["improvement-rollout-status", objectId], 1);
  assert.equal(health.attempts.failed, 1);
  assert.ok(health.reasons.includes("shadow-failure-budget"));
  assert.equal(call(path, ["improvement-pause", objectId, staged.rolloutId]).phase, "paused");
  assert.match(call(path, ["improvement-shadow", objectId, staged.rolloutId, "ticket:03", broken], 2), /paused/i);
  assert.equal((await improvement.improvementStatus(path, objectId)).release.id, seed.release.id);
});
