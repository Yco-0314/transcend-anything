import test from "node:test";
import assert from "node:assert/strict";
import { fitFieldMap, auditFieldMap } from "../src/field-map.ts";

function binaryRows(width: number) {
  return Array.from({length: 2 ** width}, (_, i) => i.toString(2).padStart(width, "0"));
}
const spec = {schemaVersion: 1, targetSha256: "c".repeat(64), inputs: ["a","b","c"], outputs: ["v","w","x","y"], budget: 16, observations: []};
const output = (s: string) => s[0] + String(1 - Number(s[2])) + "01";

test("minimum worst-case batches recover copied, inverted, and both constant fields with arbitrary prior observations", () => {
  const rows = binaryRows(3);
  for (let mask = 0; mask < 256; mask++) {
    const prior = rows.filter((_, i) => (mask & 1 << i) !== 0).map(input => ({input,output:output(input)}));
    const plan = fitFieldMap({...spec,observations:prior});
    const candidates = Math.max(...plan.outputs.map(row => row.candidateCount));
    assert.equal(plan.requiredQueries, Math.ceil(Math.log2(candidates)));
    const next = plan.queries.map(input => ({input,output:output(input)}));
    assert.equal(new Set([...prior,...next].map(r => r.input)).size, prior.length + next.length);
    const fit = fitFieldMap({...spec,observations:[...prior,...next]});
    assert.equal(fit.status, "identified");
    assert.deepEqual(fit.outputs.map(o => o.rule), [{input:"a",inverted:false},{input:"c",inverted:true},{input:null,inverted:false},{input:null,inverted:true}]);
  }
});

test("preserves ambiguity under a budget and withholds a model contradicted by an independent example", () => {
  const make = (inputs: string[]) => inputs.map(input => ({input,output:output(input)}));
  assert.equal(fitFieldMap({...spec,budget:0}).status, "budget-exhausted");
  const capped = fitFieldMap({...spec,budget:1});
  assert.equal(capped.guaranteedWithinBudget, false);
  assert.equal(capped.queries.length, 1);
  const trained = {...spec,observations:make(fitFieldMap(spec).queries)};
  const unseen = binaryRows(3).find(s => !trained.observations.some(row => row.input === s))!;
  const checked = auditFieldMap(trained,{schemaVersion:1,targetSha256:spec.targetSha256,observations:make([unseen])});
  assert.equal(checked.status,"confirmed-on-checks");
  const bad = auditFieldMap(trained,{schemaVersion:1,targetSha256:spec.targetSha256,observations:[{input:unseen,output:"0000"}]});
  assert.equal(bad.status,"refuted");
  assert.equal(bad.firstMismatch?.input,unseen);
  assert.throws(() => auditFieldMap(trained,{schemaVersion:1,targetSha256:spec.targetSha256,observations:trained.observations}), /independent|overlap/i);
  assert.throws(() => auditFieldMap(trained,{schemaVersion:1,targetSha256:"a".repeat(64),observations:make([unseen])}), /target/i);
  assert.equal(fitFieldMap({...spec,observations:[{input:"000",output:"0000"},{input:"000",output:"1000"}]}).status,"inconsistent");
});
