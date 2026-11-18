import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runImprovementLearning } from "../src/improvement-learning.ts";

function round(id: string, phase: string, queue: string) {
  const ticket = (suffix: string) => ({
    id: id + "-" + suffix, input: { topic: id + "-" + suffix }, expected: { queue },
  });
  return {
    id, family: "service-desk", kind: "workflow", phase,
    developmentCases: [ticket("review")], cases: [ticket("independent")],
    candidates: { manual: { defaultQueue: "manual", rules: [] }, desks: { defaultQueue: "desks", rules: [] } },
  };
}

function campaign() {
  return {
    schemaVersion: 2, evidence: "fixture", model: "service-desk-trial", actions: ["manual", "desks"],
    fixedAction: "desks", attemptBudget: 2, deadlineMs: 3000,
    rounds: [round("seed", "development", "manual"), round("june", "holdout", "desks"), round("july", "holdout", "desks")],
  };
}

async function run(t: TestContext, packet: ReturnType<typeof campaign>) {
  const workspace = await mkdtemp(join(tmpdir(), "ta-forward-campaign-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, "packet.json");
  await writeFile(path, JSON.stringify(packet));
  return runImprovementLearning(workspace, path);
}

test("continuing from new development feedback can change the next search while the frozen seed stays fixed", async (t) => {
  const report = await run(t, campaign());
  assert.equal(report.schemaVersion, 2);
  const { learning, frozen, reset, fixed } = report.arms;
  const trace = (arm: typeof learning) => arm.rounds.map(({ trials }) => trials.map(({ action }) => action));
  assert.deepEqual(trace(learning), [["manual"], ["manual", "desks"], ["desks"]]);
  assert.deepEqual(trace(frozen), [["manual"], ["manual", "desks"], ["manual", "desks"]]);
  assert.deepEqual(trace(reset), trace(frozen));
  assert.deepEqual(learning.rounds[1].inherited, frozen.rounds[1].inherited);
  assert.equal(learning.heldOut.acceptedRounds, 2);
  assert.equal(fixed.heldOut.totalEvaluations, 4);
  assert.equal(report.comparisons.frozen.observed, "same-acceptance-fewer-evaluations");
});

test("a paired case report shows opposite changes, protected regressions, and tickets neither arm scored", async (t) => {
  const packet = campaign();
  const july = packet.rounds[2];
  july.candidates.manual.rules.push({ when: { topic: "july-review" }, then: { queue: "desks" } });
  july.cases.push({ id: "billing", input: { topic: "billing" }, expected: { queue: "manual" }, protected: true });
  packet.rounds.push(round("august", "holdout", "no-known-route"));
  const report = await run(t, packet);
  assert.deepEqual(report.comparisons.frozen.pairedCases, {
    total: 4, bothPassed: 1, bothFailed: 0, fixed: 1, regressed: 1,
    onlyLearningScored: 0, onlyControlScored: 0, neitherScored: 1,
    protectedRegressions: 1, firstProtectedRegression: { round: "july", id: "billing" },
    protectedOnlyLearningScored: 0, protectedOnlyControlScored: 0, protectedNeitherScored: 0, firstProtectedOnlyControlScored: null,
  });
});

test("the continuing-feedback comparison starts after the first forward round and its ranking cannot learn test answers", async (t) => {
  const packet = campaign();
  const original = await run(t, packet);
  packet.rounds[1].cases[0].expected = { queue: "changed-independent-answer" };
  const changed = await run(t, packet);
  assert.equal(original.arms.learning.rounds[1].accepted, true);
  assert.equal(changed.arms.learning.rounds[1].accepted, false);
  assert.deepEqual(changed.arms.learning.rounds[2].inherited, original.arms.learning.rounds[2].inherited);
  assert.deepEqual(changed.continuation.rounds, ["july"]);
  assert.deepEqual(changed.continuation.comparisons, original.continuation.comparisons);
  assert.equal(changed.continuation.comparisons.frozen.evaluationDelta, -1);
  assert.equal(changed.continuation.comparisons.fixed.evaluationDelta, 0);
});

test("skipping independent and protected checks cannot count as an efficiency gain", async (t) => {
  const packet = campaign();
  packet.attemptBudget = 1;
  packet.rounds[2].cases[0].expected = { queue: "manual" };
  const august = round("august", "holdout", "manual");
  august.cases[0].expected = { queue: "desks" };
  august.cases.push({ id: "protected-billing", input: { topic: "billing" }, expected: { queue: "manual" }, protected: true });
  packet.rounds.push(august);
  const report = await run(t, packet);
  const delta = report.continuation.comparisons.frozen;
  assert.equal(delta.acceptanceDelta, 0);
  assert.ok(delta.evaluationDelta < 0);
  assert.equal(delta.observed, "different-validation-coverage");
  assert.equal(delta.pairedCases.protectedRegressions, 0);
  assert.equal(delta.pairedCases.protectedOnlyControlScored, 1);
  assert.deepEqual(delta.pairedCases.firstProtectedOnlyControlScored, { round: "august", id: "protected-billing" });
});
