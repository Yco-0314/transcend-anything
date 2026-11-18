import assert from "node:assert/strict";
import test from "node:test";

import type { ImprovementDomain } from "../src/improvement-domains.ts";
import { validateLearningCohorts } from "../src/improvement-learning-cohort.ts";

function round(kind: ImprovementDomain, cases: unknown[], candidates: Record<string, unknown> = {}) {
  return { kind, developmentCases: [], cases, candidates };
}
const sample = (id: string, input: unknown) => ({ id, input });
const policy = (...fields: string[]) => ({
  schemaVersion: 1, checks: fields.map((field, i) => ({ id: "check-" + i, field, kind: "required" })),
});

test("workflow cohort follows actual routing fields across development and holdouts", () => {
  const first = round("workflow", [sample("old", { topic: "orders", orderId: "A" })]);
  const copy = round("workflow", []);
  const devCopy = { ...copy, developmentCases: [sample("new", { topic: "orders", orderId: "B", note: "else" })] };
  assert.throws(() => validateLearningCohorts([first, devCopy]), /cohort.*new/i);
  assert.doesNotThrow(() => validateLearningCohorts([first, round("workflow", [
    sample("different", { topic: "orders" }), sample("urgent", { topic: "orders", priority: "high" }),
  ])]));
  assert.throws(() => validateLearningCohorts([round("workflow", [sample("bad", { orderId: null })])]), /orderId/);
});

test("quality cohorts ignore unchecked fields on both sides of a schema change", () => {
  const narrow = round("data-quality", [sample("a", { temp: 4, line: 1 })], { a: policy("temp") });
  const wide = round("data-quality", [sample("b", { temp: 4, line: 2 })], { a: policy("line"), b: policy("temp") });
  assert.throws(() => validateLearningCohorts([narrow, wide]), /cohort/i);
  assert.throws(() => validateLearningCohorts([wide, narrow]), /cohort/i);
  const unrelated = round("data-quality", [sample("c", { temp: 1, line: 2 }), sample("d", { temp: 1, line: 3 })],
    { a: policy("temp", "line") });
  assert.doesNotThrow(() => validateLearningCohorts([narrow, unrelated]));
});

test("quality projection handles missing, null and own property names, and ignores fields from invalid candidates", () => {
  const candidates = { ok: policy("__proto__"), malformed: { schemaVersion: 1, checks: [{ field: "extra" }] } };
  const rows = [sample("missing", {}), sample("null", JSON.parse('{"__proto__":null}')),
    sample("value", JSON.parse('{"__proto__":"registered"}'))];
  assert.doesNotThrow(() => validateLearningCohorts([round("data-quality", rows, candidates)]));
  assert.throws(() => validateLearningCohorts([round("data-quality", [...rows, sample("copy", { extra: 123 })], candidates)]),
    /cohort.*copy/i);
  assert.throws(() => validateLearningCohorts([round("data-quality", rows, { bad: candidates.malformed })]), /valid.*candidate/i);
  assert.throws(() => validateLearningCohorts([round("data-quality", [sample("bad", null)], candidates)]), /record/i);
});

test("coding cohorts compare canonical JSON independently of other domains", () => {
  const a = sample("a", { fields: [1, 2], route: "help" });
  const b = sample("b", { route: "help", fields: [1, 2] });
  assert.throws(() => validateLearningCohorts([round("coding", [a]), round("coding", [b])]), /cohort.*b/i);
  assert.doesNotThrow(() => validateLearningCohorts([
    round("coding", [a, sample("different", { fields: [2, 1], route: "help" })]), round("workflow", [b]),
  ]));
});
