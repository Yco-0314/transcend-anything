import assert from "node:assert/strict";
import { test } from "node:test";

import type { BenchmarkScore } from "../src/benchmark-score.ts";
import { decideIncumbentPromotion, decidePromotion, type PromotionPair } from "../src/promotion-policy.ts";

function score(expected: number, verified = expected, correct = expected): BenchmarkScore {
  const passed = verified === expected && correct === expected;
  return {
    expected,
    reported: correct,
    correct,
    verified,
    unexpected: 0,
    passed,
    errors: passed ? [] : ["Incomplete answer"],
  };
}

function pair(id: string, overrides: Partial<PromotionPair> = {}): PromotionPair {
  return { id, raw: score(2), projected: score(2), rawInputBytes: 100, projectedInputBytes: 100, ...overrides };
}

test("admits exact answers with a measurable paired win", () => {
  const result = decidePromotion([
    pair("evidence-gain", { raw: score(2, 1) }),
    pair("smaller-input", { projectedInputBytes: 60 }),
  ]);
  assert.deepEqual(result, {
    status: "ready",
    reasons: [],
    taskCount: 2,
    exactEvidenceGain: 1,
    rawInputBytes: 200,
    projectedInputBytes: 160,
  });
  assert.equal(decidePromotion([pair("byte-only", { projectedInputBytes: 90 })]).status, "ready");
});

test("requires a measurable win even when projected answers are exact", () => {
  const result = decidePromotion([pair("unchanged")]);
  assert.equal(result.status, "blocked");
  assert.match(result.reasons.join("\n"), /no measurable win/i);
});

test("blocks an evidence regression hidden by gains on another task", () => {
  const result = decidePromotion([
    pair("evidence-gain", { raw: score(4, 1), projected: score(4), projectedInputBytes: 20 }),
    pair("evidence-regression", { projected: score(2, 1) }),
  ]);
  assert.equal(result.exactEvidenceGain, 2);
  assert.equal(result.status, "blocked");
  assert.ok(result.reasons.some((reason) => /evidence-regression.*verified/i.test(reason)));
});

test("blocks a per-task input increase despite lower total input", () => {
  const result = decidePromotion([
    pair("smaller-input", { projectedInputBytes: 20 }),
    pair("larger-input", { projectedInputBytes: 110 }),
  ]);
  assert.ok(result.projectedInputBytes < result.rawInputBytes);
  assert.equal(result.status, "blocked");
  assert.ok(result.reasons.some((reason) => /larger-input.*input bytes/i.test(reason)));
});

test("requires matching expected counts and an exact projected answer with no extra claims", () => {
  const result = decidePromotion([
    pair("changed-expectations", { raw: score(1), projectedInputBytes: 99 }),
    pair("extra-claims", { projected: { ...score(2), reported: 3, unexpected: 1 }, projectedInputBytes: 99 }),
  ]);
  assert.equal(result.status, "blocked");
  assert.ok(result.reasons.some((reason) => /changed-expectations.*expected/i.test(reason)));
  assert.ok(result.reasons.some((reason) => /extra-claims.*exact/i.test(reason)));
});

test("requires a nonempty set of unique task IDs", () => {
  const empty = decidePromotion([]);
  assert.equal(empty.status, "blocked");
  assert.match(empty.reasons.join("\n"), /at least one task/i);

  const duplicate = decidePromotion([
    pair("repeat", { projectedInputBytes: 75 }),
    pair("repeat", { projectedInputBytes: 50 }),
  ]);
  assert.equal(duplicate.status, "blocked");
  assert.match(duplicate.reasons.join("\n"), /duplicate.*repeat/i);
});

test("an incumbent comparison requires a measured improvement without sacrificing another task", () => {
  const unchanged = { id: "unchanged", incumbent: score(2), candidate: score(2),
    incumbentInputBytes: 200, candidateInputBytes: 200 };
  assert.equal(decideIncumbentPromotion([unchanged]).status, "blocked");
  assert.equal(decideIncumbentPromotion([{ ...unchanged, candidateInputBytes: 190 }]).status, "ready");
  const improved = { ...unchanged, id: "gain", incumbent: score(2, 1), candidateInputBytes: 220 };
  const gain = decideIncumbentPromotion([improved]);
  assert.equal(gain.status, "ready");
  assert.deepEqual(gain.byteGrowth, [{ id: "gain", additionalBytes: 20, verifiedGain: 1, unexpectedReduction: 0 }]);
  const regression = { ...unchanged, id: "regression", candidate: score(2, 1), candidateInputBytes: 20 };
  assert.equal(decideIncumbentPromotion([improved, regression]).status, "blocked");
  const unrelatedGrowth = { ...unchanged, id: "growth", candidateInputBytes: 220 };
  assert.match(decideIncumbentPromotion([improved, unrelatedGrowth]).reasons.join("\n"), /growth.*input bytes/i);
});
