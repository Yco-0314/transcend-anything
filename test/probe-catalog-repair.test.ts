import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { extendAuditedBehavior } from "../src/probe-catalog-repair.ts";
import { catalogOf, limits } from "../src/probe-input.ts";

const bytes = (v:unknown) => Buffer.from(JSON.stringify(v)+"\n");
const hash = (b:Buffer) => createHash("sha256").update(b).digest("hex");
function refs(pairs: [string,string][]) {
  return bytes({schemaVersion:1,caseId:"real-case",checksSha256:"3".repeat(64),source:"observed-backend",
    observations:pairs.map(([probe,outcome])=>({probe,outcome}))});
}
const fixture = {schemaVersion:1,family:"translations",candidates:["old","alias","different"],probes:[
  {id:"earlier",cost:1000000000,outcomes:["📝","📝","alt"]},
  {id:"audit-added",cost:1000000000,outcomes:["r","r","x"]},
  {id:"constructor",cost:4,outcomes:["c","c","z"]},
]};
const meta=catalogOf(bytes(fixture));

test("adds a measured column to the audited union without changing any former row, alias or fee", () => {
  const observations=refs([["constructor","c"],["audit-added","new"],["earlier","📝"]]);
  const r=extendAuditedBehavior(meta,observations,"__proto__");
  assert.equal(r.report.status,"extended");
  assert.deepEqual(r.report.missingProbeIds,[]);
  assert.equal(r.report.observed,3);
  assert.equal(r.report.observedCost,2000000004);
  assert.equal(r.report.referencesSha256,hash(observations));
  assert.equal(r.report.catalogSha256,hash(bytes(fixture)));
  assert.ok(r.expandedCatalog);
  const original=bytes(fixture);
  const expected={...fixture,candidates:[...fixture.candidates,"__proto__"],probes:fixture.probes.map((p,i)=>({
    id:p.id,cost:p.cost,outcomes:[...p.outcomes,["📝","new","c"][i]],
  }))};
  assert.deepEqual(r.expandedCatalog,bytes(expected));
  assert.equal(r.report.expandedCatalogSha256,hash(bytes(expected)));
  assert.equal(r.report.expandedCatalogBytes,bytes(expected).length);
  assert.equal(catalogOf(r.expandedCatalog).family,meta.family);
  assert.deepEqual(bytes(fixture),original);
  assert.deepEqual(meta.catalog.probes,fixture.probes);
  const noFamily=catalogOf(bytes({schemaVersion:1,...meta.catalog}));
  const another=extendAuditedBehavior(noFamily,observations,"new");
  assert.ok(another.expandedCatalog);
  assert.equal(catalogOf(another.expandedCatalog).family,null);
});

test("incomplete labels never extrapolate a column or declare an existing behavior", () => {
  for(const [evidence,missing,cost] of [
    [refs([]),["earlier","audit-added","constructor"],0],
    [refs([["audit-added","disagrees-with-everyone"]]),["earlier","constructor"],1_000_000_000],
    [refs([["constructor","c"],["earlier","📝"]]),["audit-added"],1_000_000_004],
  ] as const){
    const result=extendAuditedBehavior(meta,evidence,"new");
    assert.equal(result.report.status,"incomplete");
    assert.deepEqual(result.report.missingProbeIds,missing);
    assert.equal(result.report.observedCost,cost);
    assert.deepEqual(result.report.matchingCandidates,[]);
    assert.equal(result.expandedCatalog,null);
    assert.equal(result.report.expandedCatalogSha256,null);
  }
});

test("full observations identify every already-covered alias and take precedence over capacity", () => {
  const candidates=Array.from({length:128},(_,i)=>String(i));
  const input=catalogOf(bytes({schemaVersion:1,candidates,probes:[
    {id:"q",cost:1,outcomes:candidates.map((_,i)=>String(i%3))},
  ]}));
  const old=extendAuditedBehavior(input,refs([["q","0"]]),"new");
  assert.equal(old.report.status,"already-covered");
  assert.deepEqual(old.report.matchingCandidates,candidates.filter((_,i)=>i%3===0));
  assert.equal(old.expandedCatalog,null);
  const full=extendAuditedBehavior(input,refs([["q","novel"]]),"new");
  assert.equal(full.report.status,"catalog-limit");
  assert.equal(full.report.limit,"candidates");
  assert.equal(full.expandedCatalog,null);
  assert.equal(extendAuditedBehavior(input,refs([]),"new").report.status,"incomplete");
  assert.throws(()=>extendAuditedBehavior(input,refs([]),"0"),/candidate/i);
  assert.throws(()=>extendAuditedBehavior(input,refs([]),"\n"),/candidate/i);
});

test("rejects duplicate or undeclared observations and invalid labels before inventing evidence", () => {
  for(const obs of [
    refs([["missing","x"]]), refs([["earlier","x"],["earlier","y"]]), refs([["earlier",""]]),
    refs([["earlier","λ".repeat(2049)]]),
  ]) assert.throws(()=>extendAuditedBehavior(meta,obs,"new"));
});

test("accepts exactly 8 MiB of UTF-8 including newline and refuses one byte more", () => {
  const n=700, a="a".repeat(4000), b="b".repeat(4000);
  const original={schemaVersion:1,candidates:["a","b"],probes:Array.from({length:n},(_,i)=>({
    id:"q"+i,cost:1,outcomes:[a,b],
  }))};
  const prior=catalogOf(bytes(original));
  const name="新增";
  const withMinimum={...original,candidates:[...original.candidates,name],probes:original.probes.map(p=>({...p,outcomes:[...p.outcomes,"λ"]}))};
  let needed=limits.catalog-bytes(withMinimum).length;
  assert.ok(needed>0 && needed<n*4094);
  const pairs=original.probes.map((p):[string,string]=>{
    const add=Math.min(4094,needed);
    needed-=add;
    return [p.id,"λ"+"x".repeat(add)];
  });
  assert.equal(needed,0);
  const exact=extendAuditedBehavior(prior,refs(pairs),name);
  assert.equal(exact.report.status,"extended");
  assert.equal(exact.expandedCatalog?.length,limits.catalog);
  pairs.at(-1)![1]+="x";
  const over=extendAuditedBehavior(prior,refs(pairs),name);
  assert.equal(over.report.status,"catalog-limit");
  assert.equal(over.report.limit,"bytes");
  assert.equal(over.report.expandedCatalogBytes,limits.catalog+1);
  assert.equal(over.expandedCatalog,null);
  assert.equal(over.report.expandedCatalogSha256,null);
});

test("conflicting prior real observations prevent repair and cannot fill independent evidence gaps", () => {
  const old=[{probe:"earlier",outcome:"📝"},{probe:"audit-added",outcome:"past"},
    {probe:"audit-added",outcome:"past"},{probe:"constructor",outcome:"c"}];
  const partial=extendAuditedBehavior(meta,refs([["audit-added","now"]]),"new",old);
  assert.equal(partial.report.status,"inconsistent");
  assert.equal(partial.report.conflictingObservations,2);
  assert.deepEqual(partial.report.firstConflict,{probe:"audit-added",priorOutcome:"past",auditedOutcome:"now"});
  assert.deepEqual(partial.report.missingProbeIds,["earlier","constructor"]);
  assert.equal(partial.report.observedCost,1_000_000_000);
  assert.equal(partial.expandedCatalog,null);
  const agrees=extendAuditedBehavior(meta,refs([["audit-added","past"]]),"new",old);
  assert.equal(agrees.report.status,"incomplete");
  assert.equal(agrees.report.observed,1);
  assert.equal(agrees.report.firstConflict,null);
  const disagreeEvenThoughCovered=extendAuditedBehavior(meta,refs([["earlier","📝"],["audit-added","r"],["constructor","c"]]),"new",old);
  assert.equal(disagreeEvenThoughCovered.report.status,"inconsistent");
  assert.equal(disagreeEvenThoughCovered.expandedCatalog,null);
});

test("the full small observation space admits exactly the previously unseen complete signatures", () => {
  const rows=["q0","q1","q2","q3"];
  const original=["0000","1010","1010","1111"];
  const candidates=["zero","mixed","duplicate","ones"];
  const c=catalogOf(bytes({schemaVersion:1,candidates,probes:rows.map((id,k)=>({
    id,cost:2**k,outcomes:original.map(s=>s[k]),
  }))}));
  for (let i=0;i<81;i++) {
    const signature=Array.from({length:4},(_,k)=>["0","1",null][Math.floor(i/3**k)%3]);
    const acquired: [string,string][]=[];
    for(const [k,v] of signature.entries()) if(v!==null) acquired.push([rows[k],v]);
    const independent=refs(acquired.toReversed());
    const result=extendAuditedBehavior(c,independent,"new");
    assert.equal(result.report.observed,acquired.length);
    assert.equal(result.report.observedCost,signature.reduce((sum,v,k)=>sum+(v===null?0:2**k),0));
    if(acquired.length<4) {
      assert.equal(result.report.status,"incomplete");
      assert.equal(result.expandedCatalog,null);
    } else {
      const expected=candidates.filter((_,j)=>original[j]===signature.join(""));
      assert.deepEqual(result.report.matchingCandidates,expected);
      assert.equal(result.report.status,expected.length?"already-covered":"extended");
      if(!expected.length){
        assert.ok(result.expandedCatalog);
        assert.deepEqual(catalogOf(result.expandedCatalog).catalog.probes.map(p=>p.outcomes.at(-1)),signature);
      }
    }
  }
});
