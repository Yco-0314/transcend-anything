import assert from "node:assert/strict";
import { test } from "node:test";
import { runPayoffArms, type PayoffHistory } from "../src/reasoning-payoff.ts";
import type { ReasoningCase } from "../src/reasoning-family.ts";

function problem(id: string, costs: number[], traits: string[] = []): ReasoningCase {
  const policies = ["incumbent", "first", "second"];
  return { id, problem: { key: id, policies, traits,
    solve(policy, limit) {
      const work = costs[policies.indexOf(policy)];
      return work <= limit ? { status: "solved", answer: true, work } : { status: "exhausted", work: limit };
    },
    verify(answer) { return answer === true; },
  } };
}

test("inherited search stops retrying alternatives that cannot repay their exploration", () => {
  const history: PayoffHistory = new Map();
  const setup = { workBudget: 200, policyAttempts: 2, adoptionHorizon: 2 };
  const development = [problem("development", [100, 80, 150])];
  const holdout = [problem("holdout", [110, 90, 160])];
  const first = runPayoffArms(development, holdout, setup, history);
  assert.deepEqual(first.inherited.development.map(({ policy }) => policy), ["incumbent", "first"]);
  assert.equal(first.inherited.decisions[0].selected, "incumbent");
  assert.equal(first.inherited.decisions[0].rationale, "exploration-cost");
  const second = runPayoffArms(development, holdout, setup, history);
  assert.deepEqual(second.inherited.development.map(({ policy }) => policy), ["incumbent", "second"]);
  const third = runPayoffArms(development, holdout, setup, history);
  assert.deepEqual(third.inherited.development.map(({ policy }) => policy), ["incumbent"]);
  assert.equal(third.reset.development.length, 2);
  assert.equal(third.inherited.decisions[0].rationale, "no-affordable-probe");
});

test("inherited decisions are local to an input trait and holdout feedback does not update history", () => {
  const history: PayoffHistory = new Map();
  const setup = { workBudget: 300, policyAttempts: 2, adoptionHorizon: 10 };
  const result = runPayoffArms([
    problem("g1-dev", [100, 60, 150], ["uniform"]),
    problem("g2-dev", [101, 110, 120]),
  ], [
    problem("g1", [100, 200, 150], ["uniform"]),
    problem("g2", [100, 110, 120]),
    problem("unseen", [40, 20, 30], ["other"]),
  ], setup, history);
  assert.deepEqual(result.inherited.holdout.map(({ id, policy, work }) => [id, policy, work]), [
    ["g1", "first", 200], ["g2", "incumbent", 100], ["unseen", "incumbent", 40],
  ]);
  assert.equal(history.has("other"), false);
  assert.equal(history.get("uniform")!.find(({ policy }) => policy === "first")!.pairedCandidateWork, 60);
});

test("an exhausted incumbent reopens bounded search and a verified challenger can recover coverage", () => {
  const setup = { workBudget: 200, policyAttempts: 2, adoptionHorizon: 2 };
  const history: PayoffHistory = new Map();
  const prior = [problem("prior", [100, 110, 120])];
  runPayoffArms(prior, prior, setup, history);
  runPayoffArms(prior, prior, setup, history);
  const recovered = runPayoffArms([problem("dev", [2000, 100, 120])],
    [problem("holdout", [2100, 110, 120])], setup, history);
  assert.equal(recovered.inherited.decisions[0].selected, "first");
  assert.equal(recovered.inherited.decisions[0].rationale, "coverage-recovery");
  assert.equal(recovered.inherited.holdout[0].verified, true);
});
