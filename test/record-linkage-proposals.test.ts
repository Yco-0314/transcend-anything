import assert from "node:assert/strict";
import { test } from "node:test";
import { generateImprovementCandidates } from "../src/improvement-generate.ts";
import { previewRecordLinkage, type RecordLinkagePolicy } from "../src/record-linkage.ts";
import { linkageMethod, validateLinkageSearch } from "../src/record-linkage-proposals.ts";

const seed: RecordLinkagePolicy = { schemaVersion: 1, detailId: "source",
  keys: [{ record: "internal", detail: "catalog" }, { record: "external", detail: "reference" }],
  enabledKeys: [], fields: [{ record: "category", detail: "type" }] };

const detail = { source: 18, catalog: "N5", reference: "A3", type: "frame" };
const first = { record: { internal: "N5" }, details: [detail] };
const second = { record: { external: "A3" }, details: [detail] };
const both = { record: { ...first.record, ...second.record }, details: [detail] };
const active = { ...seed, enabledKeys: ["internal", "external"] };
function correction(input: unknown, parent: RecordLinkagePolicy, target: RecordLinkagePolicy, runId: string) {
  return { runId, input, output: { status: "returned", output: previewRecordLinkage(parent, input) },
    expected: previewRecordLinkage(target, input) };
}
function propose(artifact: RecordLinkagePolicy, development: ReturnType<typeof correction>[]) {
  return generateImprovementCandidates({ domain: "record-linkage", release: { id: "r1", artifact }, development }, 1);
}
test("only attributable complete corrections change record linkage keys, with planning costs", () => {
  const observed = [correction(first, seed, active, "d1"), correction(second, seed, active, "d2")];
  const generated = propose(seed, observed);
  assert.equal(generated.method, linkageMethod);
  assert.deepEqual(generated.candidates, [active]);
  assert.deepEqual(generated.linkage, { reviewedOutputs: 2, keyProbes: 2, consistencyChecks: 2 });
  assert.deepEqual(propose(active, [correction(second, active, seed, "d3")]).candidates, [{ ...seed, enabledKeys: ["internal"] }]);
  assert.deepEqual(propose(seed, [correction(both, seed, active, "ambiguous")]).candidates, []);
  const forged = structuredClone(observed[0]);
  forged.expected.matched = 999;
  assert.deepEqual(propose(seed, [forged]).candidates, []);
  const contrary = correction({ record: { external: "A3" }, details: [{ ...detail, source: 41 }] }, seed, seed, "preserve");
  assert.deepEqual(propose(seed, [...observed, contrary]).candidates, []);
  assert.deepEqual(seed.enabledKeys, []);
});

test("planning counters cannot outnumber their recorded development runs", () => {
  const report = { method: linkageMethod, budget: 1, attempts: [], linkage: { reviewedOutputs: 1, keyProbes: 1, consistencyChecks: 0 } };
  assert.doesNotThrow(() => validateLinkageSearch(report, "record-linkage", ["r"]));
  assert.throws(() => validateLinkageSearch(report, "coding", ["r"]), /linkage/i);
  assert.throws(() => validateLinkageSearch(report, "record-linkage", []), /linkage/i);
  assert.throws(() => validateLinkageSearch({ ...report, linkage: { ...report.linkage, keyProbes: 9 } }, "record-linkage", ["r"]), /linkage/i);
  assert.throws(() => validateLinkageSearch({ ...report, budget: 0 }, "record-linkage", ["r"]), /linkage/i);
  assert.throws(() => validateLinkageSearch(report, "record-linkage", ["r"], true), /lineage/i);
  const attempt = { artifactSha256: "b".repeat(64), valid: true, elapsedMs: 2, casesPassed: 1 };
  const attempted = { ...report, attempts: [attempt], linkage: { ...report.linkage, consistencyChecks: 1 } };
  assert.doesNotThrow(() => validateLinkageSearch(attempted, "record-linkage", ["r"]));
  assert.throws(() => validateLinkageSearch({ ...attempted, attempts: [{ ...attempt, casesPassed: 2 }] }, "record-linkage", ["r"]), /attempt/i);
  assert.throws(() => validateLinkageSearch({ ...attempted, status: "no-candidate", id: "s", parent: "p" }, "record-linkage", ["r"], true), /attempt/i);
});
