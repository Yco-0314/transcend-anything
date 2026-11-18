import assert from "node:assert/strict";
import test from "node:test";
import { sameEvaluationResults } from "../src/improvement-learning-consistency.ts";

const sha = "a".repeat(64);
function observation(action: string, candidateSha256: string, passed: boolean) {
  return { action, candidateSha256, status: passed ? "accepted" : "rejected", elapsedMs: 1,
    checks: [{ id: "case", passed, protected: true }] };
}
const rejected = observation("first", sha, false);
const acceptedAlias = observation("third", sha, true);
const other = observation("second", "b".repeat(64), true);

test("conflicting repeated observations for an aliased artifact invalidate either comparison direction", () => {
  const left = { trials: [rejected, other], evaluation: other };
  const right = { trials: [rejected, acceptedAlias], evaluation: acceptedAlias };
  assert.equal(sameEvaluationResults(left, right), false);
  assert.equal(sameEvaluationResults(right, left), false);
  assert.equal(sameEvaluationResults({ trials: [other], evaluation: null }, right), false);
});

test("checks compare by artifact within the same suite, including the final scoring suite", () => {
  const first = { trials: [acceptedAlias], evaluation: rejected };
  const otherAlias = { ...acceptedAlias, action: "different-name", elapsedMs: 12 };
  assert.equal(sameEvaluationResults(first, { trials: [otherAlias], evaluation: rejected }), true);
  assert.equal(sameEvaluationResults(first, { trials: [otherAlias], evaluation: acceptedAlias }), false);
  const error = { action: "invalid", candidateSha256: null, status: "error", elapsedMs: 1, error: "Invalid candidate" };
  assert.equal(sameEvaluationResults(first, { trials: [error], evaluation: null }), true);
});
