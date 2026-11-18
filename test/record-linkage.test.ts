import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluateImprovement, executeImprovement, improvementDomainContract, validateImprovementArtifact } from "../src/improvement-domains.ts";
import type { RecordLinkagePolicy } from "../src/record-linkage.ts";

const policy: RecordLinkagePolicy = {
  schemaVersion: 1, detailId: "sourceId",
  keys: [{ record: "partNo", detail: "part" }, { record: "sku", detail: "sku" }],
  enabledKeys: ["partNo"],
  fields: [{ record: "vendor", detail: "supplier" }, { record: "qty", detail: "units" }],
};
const red = { sourceId: 0, part: "P-1", sku: 21, supplier: "North", units: 5 };
const blue = { sourceId: "2", part: "P-2", sku: 22, supplier: "East", units: 3 };
const details = [red, blue];
const incomplete = { partNo: "P-1", sku: 21, vendor: "", qty: 0, tags: ["keep", "order"] };
const review = (record: unknown) => ({ decision: "review", matched: null, record, provenance: {} });

test("record linkage fills only missing fields and cites the row and source column of each edit", async () => {
  assert.deepEqual(improvementDomainContract("record-linkage"), { schemaVersion: 1, permissions: [] });
  const input = { record: incomplete, details };
  const expected = { decision: "enrich", matched: 0, record: { ...incomplete, vendor: "North" },
    provenance: { vendor: { detailId: 0, field: "supplier" } } };
  const absent = { record: { sku: 22 }, details };
  const alternate = { ...policy, enabledKeys: ["sku"] };
  assert.deepEqual(await executeImprovement("record-linkage", alternate, absent), {
    decision: "enrich", matched: "2", record: { sku: 22, vendor: "East", qty: 3 },
    provenance: { vendor: { detailId: "2", field: "supplier" }, qty: { detailId: "2", field: "units" } },
  });
  assert.deepEqual(await evaluateImprovement("record-linkage", policy, [
    { id: "normal", input, expected },
    { id: "reversed", input: { record: incomplete, details: [...details].reverse() }, expected, protected: true },
  ]), { checks: [{ id: "normal", passed: true, protected: false }, { id: "reversed", passed: true, protected: true }] });
  assert.equal(input.record.vendor, "");
  const known = { partNo: null, sku: false, vendor: " ", qty: false };
  assert.deepEqual(await executeImprovement("record-linkage", policy, { record: known, details: [] }),
    { decision: "unchanged", matched: null, record: known, provenance: {} });
});

test("incomplete records go to review when any supplied key is inconsistent or the source pool lacks a unique identity", async () => {
  const vectors = [
    { record: { ...incomplete, sku: 22 }, details }, // disabled secondary key contradicts the primary
    { record: { ...incomplete, sku: "21" }, details },
    { record: { ...incomplete, partNo: " P-1" }, details },
    { record: { sku: 21 }, details }, // sole key cannot initiate a match
    { record: {}, details },
    { record: incomplete, details: [] },
    { record: incomplete, details: [red, { ...blue, part: red.part }] },
    { record: incomplete, details: [red, { ...blue, sourceId: 0 }] },
    { record: incomplete, details: [red, { ...blue, sourceId: null }] },
    { record: incomplete, details: [red, { ...blue, sourceId: 2 ** 54 }] },
    { record: { ...incomplete, partNo: " " }, details: [{ ...red, part: " " }] },
    { record: { partNo: "P-1", qty: null }, details: [{ ...red, units: "" }] }, // all missing fields or none
  ];
  for (const input of vectors) {
    assert.deepEqual(await executeImprovement("record-linkage", policy, input), review(input.record));
  }
});

test("record linkage restricts policy mappings to explicit own columns and immutable identities", () => {
  const single = (target: string, source: string) => [{ record: target, detail: source }];
  for (const artifact of [
    { ...policy, schemaVersion: 0 }, { ...policy, keys: [] }, { ...policy, fields: [] },
    { ...policy, externalCode: "x" }, { ...policy, enabledKeys: ["title"] }, { ...policy, enabledKeys: ["partNo", "partNo"] },
    { ...policy, keys: [...policy.keys, { record: "partNo", detail: "serial" }] },
    { ...policy, keys: [...policy.keys, { record: "serial", detail: "sku" }] },
    { ...policy, fields: single("partNo", "supplier") }, { ...policy, fields: single("extra", "sku") },
    { ...policy, fields: single("sourceId", "supplier") }, { ...policy, fields: single("extra", "sourceId") },
    { ...policy, fields: single("__proto__", "supplier") }, { ...policy, keys: single("partNo", "constructor") },
    { ...policy, detailId: "prototype" }, { ...policy, keys: [{ ...policy.keys[0], nested: true }] },
    { ...policy, fields: [{ record: "A".repeat(129), detail: "value" }] },
    { ...policy, fields: Array.from({ length: 65 }, (_, i) => ({ record: "field" + i, detail: "field" + i })) },
  ]) assert.throws(() => validateImprovementArtifact("record-linkage", artifact), /record-linkage/i);
});

test("structurally invalid inputs fail while ordinary field names keep exact own-property semantics", async () => {
  for (const input of [[], {}, { record: null, details }, { record: incomplete, details: [[]] },
    { record: {}, details, extra: true }, { record: {}, details: Array(257).fill({}) }]) {
    await assert.rejects(executeImprovement("record-linkage", policy, input), /record-linkage input/i);
  }
  const special = { ...policy, fields: [{ record: "toString", detail: "vendor.code" }] };
  const record = JSON.parse('{"__proto__":{"unrelated":true},"partNo":"P-1"}');
  const result = await executeImprovement("record-linkage", special, {
    record, details: [{ ...red, "vendor.code": false, vendor: { code: "unrelated nested path" } }],
  });
  assert.deepEqual(result, { decision: "enrich", matched: 0, record: { ...record, toString: false },
    provenance: { toString: { detailId: 0, field: "vendor.code" } } });
});

test("linkage receipts stay within the same byte limit as a qualification expectation", async () => {
  const fields = Array.from({ length: 64 }, (_, i) => ({ record: "target" + i, detail: "d" + i }));
  const manyFields = { ...policy, detailId: "id", keys: [{ record: "id", detail: "id" }], enabledKeys: ["id"], fields };
  const id = "x".repeat(250);
  const input = { record: { id, old: "p".repeat(256 * 1024 - 1700) },
    details: [{ id, ...Object.fromEntries(fields.map(field => [field.detail, 1])) }] };
  assert.ok(Buffer.byteLength(JSON.stringify(input)) < 256 * 1024);
  await assert.rejects(executeImprovement("record-linkage", manyFields, input), /record-linkage output exceeds/i);
});
