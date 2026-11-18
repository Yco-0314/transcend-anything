import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { auditImprovementLearning } from "../src/improvement-learning-audit.ts";

const route = (queue: string) => ({ defaultQueue: queue, rules: [] });
function round(id: string, phase: string, answers: string[], candidates: Record<string, unknown>) {
  const ticket = (suffix: string, queue: string, guarded = false) => ({
    id: id + "-" + suffix, input: { topic: id + "-" + suffix }, expected: { queue }, protected: guarded,
  });
  return { id, phase, kind: "workflow", family: "tickets", candidates,
    developmentCases: [ticket("dev", "triage")], cases: answers.map((queue, index) => ticket(String(index), queue, index === 2)) };
}

function campaign() {
  const candidates = { alpha: route("a"), beta: route("b"), same: { rules: [], defaultQueue: "a" } };
  return { schemaVersion: 2, evidence: "fixture", model: "routing", actions: Object.keys(candidates),
    attemptBudget: 1, deadlineMs: 1000, rounds: [round("seed", "development", ["seed"], candidates),
      round("first", "holdout", ["a", "b", "c"], candidates), round("next", "holdout", ["a", "a"], candidates)] };
}

async function archive(t: TestContext, packet: unknown) {
  const directory = await mkdtemp(join(tmpdir(), "ta-catalog-audit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = JSON.stringify(packet);
  await writeFile(join(directory, "packet.json"), bytes);
  await writeFile(join(directory, "report.json"), "wrong previous result");
  return { directory, sha: createHash("sha256").update(bytes).digest("hex") };
}

test("audit rescans only holdouts and distinguishes one action per round from one per case", async (t) => {
  const { directory, sha } = await archive(t, campaign());
  const report = await auditImprovementLearning(directory, sha);
  assert.equal(report.packetSha256, sha);
  assert.deepEqual(report.holdout.rounds, { lower: 1, upper: 1, total: 2 });
  assert.deepEqual(report.holdout.bestSingleActionCases, { lower: 3, upper: 3, total: 5 });
  assert.deepEqual(report.holdout.individuallyReachableCases, { lower: 4, upper: 4, total: 5 });
  assert.equal(report.holdout.commonFailures, 1);
  assert.equal(report.holdout.distinctEvaluations, 4);
  assert.deepEqual(report.continuation.rounds, { lower: 1, upper: 1, total: 1 });
  assert.deepEqual(report.rounds.map(({ id }) => id), ["first", "next"]);
  assert.deepEqual(report.rounds[0].candidates.map(({ actions, passedCaseIndexes }) => [actions, passedCaseIndexes]),
    [[["alpha", "same"], [0]], [["beta"], [1]]]);
  assert.deepEqual(report.rounds[0].cases[2], { id: "first-2", protected: true, status: "common-failure" });
  assert.deepEqual((await readdir(directory)).sort(), ["packet.json", "report.json"]);
});

test("an invalid candidate widens only unresolved bounds and never creates a shared mistake", async (t) => {
  const packet = campaign();
  for (const row of packet.rounds) row.candidates.same = { rules: [] };
  const { directory, sha } = await archive(t, packet);
  const report = await auditImprovementLearning(directory, sha);
  assert.deepEqual(report.holdout.rounds, { lower: 1, upper: 2, total: 2 });
  assert.deepEqual(report.holdout.bestSingleActionCases, { lower: 3, upper: 5, total: 5 });
  assert.deepEqual(report.holdout.individuallyReachableCases, { lower: 4, upper: 5, total: 5 });
  assert.equal(report.holdout.commonFailures, 0);
  assert.equal(report.holdout.unresolvedCases, 1);
  assert.equal(report.rounds[0].candidates[2].status, "error");
  assert.deepEqual(report.rounds[0].cases[2], { id: "first-2", protected: true, status: "unknown" });
});

test("the packet digest and original validation are enforced before running holdout programs", async (t) => {
  const packet = campaign();
  packet.rounds[2].cases[0].input = packet.rounds[0].developmentCases[0].input;
  const { directory, sha } = await archive(t, packet);
  await assert.rejects(auditImprovementLearning(directory, "0".repeat(64)), /digest mismatch/);
  await assert.rejects(auditImprovementLearning(directory, "x"), /SHA-256/);
  await assert.rejects(auditImprovementLearning(directory, sha), /cohort reused/);
});

test("a legacy frozen-search campaign gets holdout bounds without a continuing-feedback window", async (t) => {
  const packet = campaign();
  packet.schemaVersion = 1;
  const { directory, sha } = await archive(t, packet);
  const report = await auditImprovementLearning(directory, sha);
  assert.equal(report.campaignVersion, 1);
  assert.equal(Object.hasOwn(report, "continuation"), false);
  assert.deepEqual(report.holdout.rounds, { lower: 1, upper: 1, total: 2 });
});

test("shared budget exhaustion and a timed-out program leave no affirmative failure witnesses", async (t) => {
  const packet = campaign();
  packet.deadlineMs = 80;
  for (const row of packet.rounds) {
    row.kind = "coding";
    for (const action of packet.actions) row.candidates[action] = {
      entrypoint: "run", source: "export async function run() { await new Promise(resolve => setTimeout(resolve, 300)); return 0 }",
    };
  }
  const { directory, sha } = await archive(t, packet);
  const report = await auditImprovementLearning(directory, sha);
  assert.deepEqual(report.rounds.map(({ candidates }) => [candidates[0].status, candidates[0].deadlineSource]),
    [["timeout", "campaign"], ["timeout", "campaign"]]);
  assert.equal(report.holdout.commonFailures, 0);
  assert.equal(report.holdout.unresolvedCases, 5);
  assert.equal(report.holdout.distinctEvaluations, 2);
  const limited = await auditImprovementLearning(directory, sha, 1);
  assert.ok(limited.rounds.every(({ candidates }) => candidates[0].status === "budget-exhausted"));
  assert.equal(limited.holdout.distinctEvaluations, 0);
});
