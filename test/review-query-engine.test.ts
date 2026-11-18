import assert from "node:assert/strict";
import { test } from "node:test";
import { inputIdentity } from "../src/improvement-identity.ts";
import { selectReviewQuery } from "../src/review-query-engine.ts";

const keep = { valid: true, failures: [] };
const fields = ["f", "g", "h", "j"];
const candidates = fields.map((field, i) => ({
  id: i === 0 ? "parent" : field,
  artifact: { schemaVersion: 1, checks: [{ id: field, field, kind: "required" }] },
}));
const all = Object.fromEntries(fields.map(f => [f, 1]));
const row = (id: string, missing: string[], cost: number) => ({
  id, cost, input: Object.fromEntries(fields.filter(f => !missing.includes(f)).map(f => [f, 1])),
});

test("the best price for a guaranteed elimination can beat the biggest partition", async () => {
  const pool = [row("four", fields, 5), row("two", ["f"], 1), row("balanced", ["g","h"], 2), row("later", fields, 5)];
  const report = await selectReviewQuery("data-quality", candidates, [], pool, 24);
  assert.equal(report.status, "review");
  assert.equal(report.coverage, "optimal");
  assert.deepEqual(report.survivors, ["parent","g","h","j"]);
  assert.deepEqual(report.selected, { id:"two", cost:1, guaranteedEliminations:1, groups:[
    { valueSha256:inputIdentity({ valid:false, failures:["f"] }), candidateIds:["parent"] },
    { valueSha256:inputIdentity(keep), candidateIds:["g","h","j"] },
  ] });
  assert.deepEqual(report.work, { knownExecutions:0, poolExecutions:8, failedExecutions:0, completedPoolInputs:2, failedPoolInputs:0 });
});

test("equal cost and quality retain the first supplied sample without editing pool order", async () => {
  const pool = [row("late", fields, 99), row("first-cheap", fields, 1), row("second-cheap", fields, 1)];
  const before = structuredClone(pool);
  const found = await selectReviewQuery("data-quality", candidates, [{ id:"seed", input:all, expected:keep }], pool, 8);
  assert.equal(found.selected?.id, "first-cheap");
  assert.equal(found.selected?.guaranteedEliminations, 3);
  assert.equal(found.coverage, "optimal");
  assert.equal(found.work.poolExecutions, 4);
  assert.equal(found.work.knownExecutions, 4);
  assert.deepEqual(pool,before);
});

test("a whole known panel and a full prediction panel are required before a new label can be spent", async () => {
  const pool = [row("equal", [], 1), row("partition", ["f"], 1), row("higher", fields, 1)];
  const known = [{ id:"seed", input:all, expected:keep }];
  const limited = await selectReviewQuery("data-quality", candidates, known, pool, 3);
  assert.equal(limited.status, "budget-exhausted");
  assert.deepEqual(limited.survivors, []);
  assert.equal(limited.work.knownExecutions, 0);
  const equal = await selectReviewQuery("data-quality", candidates, known, pool, 11);
  assert.equal(equal.status, "budget-exhausted");
  assert.equal(equal.selected, null);
  assert.equal(equal.work.poolExecutions, 4);
  const prefix = await selectReviewQuery("data-quality", candidates, known, pool, 15);
  assert.equal(prefix.status, "review");
  assert.equal(prefix.selected?.id, "partition");
  assert.equal(prefix.coverage, "partial");
  assert.equal(prefix.work.poolExecutions, 8);
});

test("known answers exclude incompatible candidates before choosing the next input", async () => {
  const pool = [row("extra", fields, 1)];
  for (const [wanted, status, surviving] of [
    [{ valid:false, failures:["g"] }, "one-consistent", ["g"]],
    [{ valid:false, failures:["new"] }, "none-consistent", []],
  ] as const) {
    const receipt = await selectReviewQuery("data-quality", candidates, [{ id:"seed", input:{}, expected:wanted }], pool, 4);
    assert.equal(receipt.status, status);
    assert.deepEqual(receipt.survivors, surviving);
    assert.equal(receipt.selected, null);
    assert.equal(receipt.coverage, "not-needed");
    assert.equal(receipt.work.poolExecutions, 0);
  }
  const agreement = await selectReviewQuery("data-quality", candidates, [], [row("equal", [], 1)], 4);
  assert.equal(agreement.status, "no-disagreement");
  assert.equal(agreement.coverage, "exhaustive");
});

test("an execution failure never votes as a value or certifies agreement", async () => {
  const panel = [
    {id:"parent", artifact:{entrypoint:"run",source:"export const run = () => ({ a: 1, b: 2 });"}},
    {id:"other", artifact:{entrypoint:"run",source:"export const run = x => { if(x.fail) throw Error('denied'); return { b: 2, a: 1 }; };"}},
  ];
  const pool = [{id:"failed", input:{fail:true}, cost:1}, {id:"same", input:{}, cost:1}];
  const result = await selectReviewQuery("coding", panel, [], pool, 4);
  assert.equal(result.status, "evaluation-failed");
  assert.equal(result.selected, null);
  assert.deepEqual(result.work, { knownExecutions:0, poolExecutions:4, failedExecutions:1, failedPoolInputs:1, completedPoolInputs:1 });
  const knownFailed = await selectReviewQuery("coding", panel, [
    {id:"known",input:{fail:true},expected:{ b:2, a:1 }},
  ], pool, 4);
  assert.equal(knownFailed.status, "one-consistent");
  assert.deepEqual(knownFailed.survivors, ["parent"]);
  assert.equal(knownFailed.work.failedExecutions, 1);
});

test("malformed sizes, IDs, costs, and answers in a pool packet are rejected before probing", async () => {
  const pool = [row("only", fields, 1)];
  for (const values of [[...candidates, candidates[0]], Array.from({length:17}, (_,i) => ({ ...candidates[0], id:String(i) }))]) {
    await assert.rejects(selectReviewQuery("data-quality", values, [], pool, 32));
  }
  for (const cost of [0, 0.5, 1001]) await assert.rejects(selectReviewQuery("data-quality", candidates, [], [{ ...pool[0], cost }], 32));
  const labeled = { ...pool[0], expected:keep };
  await assert.rejects(selectReviewQuery("data-quality", candidates, [], [labeled], 32));
  await assert.rejects(selectReviewQuery("data-quality", candidates, [], pool, 513));
  await assert.rejects(selectReviewQuery("data-quality", candidates, [], Array(65).fill(pool[0]), 32));
});
