import assert from "node:assert/strict";
import { test } from "node:test";
import { executeImprovement, type DataQualityArtifactV1 } from "../src/improvement-domains.ts";
import { proposeRequiredFeedback, validateRequiredFeedbackPlanning } from "../src/quality-required-feedback.ts";

const required = (id: string, field = id) => ({ id, field, kind: "required" as const });
const envelope = (...checks: DataQualityArtifactV1["checks"]) => ({ schemaVersion: 1 as const, checks });
const outcome = (...failures: string[]) => ({ valid: failures.length === 0, failures });
const row = (input: unknown, ...failures: string[]) => ({ input, expected: outcome(...failures) });
const protect = { id: "quantity-in-range", field: "quantity", kind: "range" as const, min: 0 };
const active = envelope(required("source"), required("old", "serial"), protect);
const allowed = envelope(required("old", "serial"), required("sku-id", "sku"), required("batch-id", "batch"));

test("required checks combine additions and retirements, preserve existing rules and validate exact ordered failures", async () => {
  const a = row({ source: "a", quantity: 5, sku: null }, "sku-id", "batch-id");
  const b = row({ source: "b", quantity: -1, sku: false, serial: "s", batch: null }, "quantity-in-range", "batch-id");
  const c = row({ source: "c", quantity: 0, serial: null, sku: "", batch: 0 });
  const { candidates, planning } = await proposeRequiredFeedback(active, allowed, [a, b, c, a], 1);
  assert.deepEqual(candidates, [envelope(required("source"), protect, required("sku-id", "sku"), required("batch-id", "batch"))]);
  assert.deepEqual(await executeImprovement("data-quality", candidates[0], { quantity: -1 }), outcome("source", "quantity-in-range", "sku-id", "batch-id"));
  assert.equal(planning.reviewedInputs, 3);
  assert.equal(planning.fieldInspections, 9);
  assert.equal(planning.candidateExecutions, 3);
  assert.equal(planning.proposed, 1);
  assert.ok(Number.isSafeInteger(planning.cpuMicros) && planning.cpuMicros >= 0);
  validateRequiredFeedbackPlanning(planning, 1);
  assert.throws(() => validateRequiredFeedbackPlanning({ ...planning, candidateExecutions: 2 }, 1));
  assert.deepEqual(active.checks, [required("source"), required("old", "serial"), protect]);
});

test("contradictions, wrong failure order, absent repair evidence and out-of-scope changes decline the whole proposal", async () => {
  const badInputs = [
    [row({ source: "x", quantity: 1 }, "sku-id"), row({ quantity: 1, source: "x" }, "batch-id")],
    [row({ source: "x", quantity: 1 }, "sku-id"), row({ source: "y", quantity: 1 })],
    [row({ source: "x", quantity: 1 }, "batch-id", "sku-id")],
    [row({ source: "x", quantity: -1 }, "sku-id")],
    [row({ source: "x", quantity: 0 }, "undeclared")],
    [row({ source: "x", serial: "known", sku: "known", batch: "known", quantity: 1 })],
    [{ input: {source:"x"}, expected: {valid: true, failures: ["sku-id"]} }],
    [{ input: null, expected: outcome("sku-id") }],
  ];
  for (const reviews of badInputs) {
    const {candidates, planning} = await proposeRequiredFeedback(active, allowed, reviews, 1);
    assert.deepEqual(candidates, []);
    validateRequiredFeedbackPlanning(planning, 0);
  }
});

test("checks without a missing witness stay intact and the last required check cannot be retired", async () => {
  const source = envelope(required("source"));
  const partial = await proposeRequiredFeedback(source, envelope(required("a"), required("b")), [row({source:"s", b:""}, "a")], 1);
  assert.deepEqual(partial.candidates, [envelope(required("source"), required("a"))]);
  assert.deepEqual((await proposeRequiredFeedback(source, source, [row({})], 1)).candidates, []);
});

test("a separately valid allowlist must not produce a candidate beyond the domain byte limit", async () => {
  const blob = { id: "large", field: "payload", kind: "enum" as const, values: [""] };
  const available = 256 * 1024 - Buffer.byteLength(JSON.stringify(envelope(blob)));
  const packed = envelope({...blob, values: ["a".repeat(available)]});
  const { candidates, planning } = await proposeRequiredFeedback(packed, envelope(required("batch")), [row({}, "large", "batch")], 1);
  assert.deepEqual(candidates, []);
  assert.equal(planning.candidateExecutions, 0);
});

test("invalid or conflicting declarations and out-of-budget searches fail before creating a policy", async () => {
  for (const invalid of [envelope(required("source", "other")), envelope(required("quantity-in-range")),
    envelope(required("duplicate"), required("duplicate", "x")), envelope(protect), [], envelope()]) {
    await assert.rejects(proposeRequiredFeedback(active, invalid, [], 1));
  }
  await assert.rejects(proposeRequiredFeedback(active, allowed, [], 0));
  await assert.rejects(proposeRequiredFeedback(active, allowed, Array(101).fill(row({})), 1));
});

test("reviewed positive results constrain the same repair as the corrected negatives", async () => {
  const old = envelope(required("source"));
  const access = envelope(required("vendor"), required("approval"));
  const negative = row({source: "one", approval: null}, "vendor");
  const keep = row({source: "two", vendor: "ok", approval: null});
  const result = await proposeRequiredFeedback(old, access, [negative, keep], 1);
  assert.deepEqual(result.candidates, [envelope(required("source"), required("vendor"))]);
  const conflict = row({source: "three", approval: true});
  assert.deepEqual((await proposeRequiredFeedback(old, access, [negative, conflict], 1)).candidates, []);
});

test("repairs and retirements reproduce all missingness combinations with four independently named checks", async () => {
  const fields = ["city", "code", "price", "alias"];
  const permitted = fields.map((field, i) => required("rule-" + i, field));
  const guard = required("key", "rowKey");
  for (let seed = 0; seed < 16; seed++) {
    const current = envelope(guard, ...permitted.filter((_, i) => (seed & (1 << i)) !== 0));
    for (let target = 0; target < 16; target++) {
      const retained = permitted.filter((_, i) => (target & seed & (1 << i)) !== 0);
      const added = permitted.filter((_, i) => (target & ~seed & (1 << i)) !== 0);
      const oracle = [...retained, ...added];
      const fullRow = {rowKey: "r", city: "", code: 1, price: 0, alias: false};
      const corrections = fields.map(field => row({...fullRow, [field]: null}, ...oracle.filter(c => c.field === field).map(c => c.id)));
      const found = await proposeRequiredFeedback(current, envelope(...permitted), corrections, 1);
      const candidate = found.candidates[0] ?? current;
      assert.equal(found.candidates.length, Number(seed !== target));
      for (let missing = 0; missing < 16; missing++) {
        const input = {...fullRow};
        fields.forEach((field, i) => { if (missing & (1 << i)) delete input[field]; });
        const expected = outcome(...oracle.filter(c => !Object.hasOwn(input, c.field)).map(c => c.id));
        assert.deepEqual(await executeImprovement("data-quality", candidate, input), expected);
      }
      validateRequiredFeedbackPlanning(found.planning, found.candidates.length);
    }
  }
});
