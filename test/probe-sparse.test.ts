import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { optimalProbePolicy, sparseProbePolicy, type PolicyNode } from "../src/probe-optimal.ts";
import type { ProbeCatalog } from "../src/probe-planner.ts";

const names = (n: number) => Array.from({length: n}, (_, i) => "candidate-" + i);

function bill(catalog: ProbeCatalog, initial: PolicyNode, candidate: number) {
  let node = initial, spent = 0;
  while (node.kind === "probe") {
    const probe = catalog.probes.find(p => p.id === node.nextProbe);
    assert.ok(probe);
    const child = node.branches.find(b => b.outcome === probe.outcomes[candidate]);
    assert.ok(child);
    spent += node.cost;
    node = child.node;
  }
  assert.ok(node.candidates.includes(catalog.candidates[candidate]));
  return spent;
}

test("a single reachable split proves all 128 identities including the two high bits", () => {
  const candidates = names(128);
  const catalog = {candidates, probes: [
    {id: "repeat", cost: 8, outcomes: candidates},
    {id: "direct", cost: 7, outcomes: candidates.map((_,i) => "value-" + (127-i))},
  ]};
  const result = sparseProbePolicy(catalog, candidates.map(() => Number.MAX_SAFE_INTEGER));
  assert.equal(result.status, "proven");
  assert.equal(result.worstCost, 7);
  const mass = (BigInt(Number.MAX_SAFE_INTEGER) + 1n) * 128n;
  assert.deepEqual(result.expectedCost, {numerator: String(mass*7n), denominator: String(mass)});
  assert.equal(result.behaviorClasses.length, 128);
  assert.ok(result.tree?.kind === "probe");
  assert.equal(result.tree.nextProbe, "direct");
  for (let i = 0; i < candidates.length; i++) assert.equal(bill(catalog,result.tree,i),7);
  assert.ok(result.work.states <= 129);
  assert.equal(optimalProbePolicy(catalog,candidates.map(()=>0)).reason, "class-limit");
});

test("partitions above 64 bits preserve actual outcome labels, original tie order and aliases", () => {
  const candidates = names(128);
  const codes = candidates.map((_, i) => i === 127 ? 64 : i);
  const catalog = {candidates, probes: [
    {id:"region", cost:2, outcomes: codes.map(i => String(i >> 4))},
    {id:"unit", cost:1, outcomes: codes.map(i => String(i % 16))},
  ]};
  const result=sparseProbePolicy(catalog,candidates.map((_,i)=>i));
  assert.ok(result.tree?.kind === "probe");
  assert.equal(result.tree.nextProbe,"region");
  assert.equal(result.worstCost,3);
  assert.deepEqual(result.behaviorClasses[64], [candidates[64],candidates[127]]);
  assert.equal(result.behaviorClasses.length,127);
  for (let i=0;i<128;i++) assert.equal(bill(catalog,result.tree,i),3);
});

// An explicit branching oracle uses candidate identities and actual string outcomes. It neither
// merges catalog probes nor shares subset calculations with the production solvers.
function enumerate(c: ProbeCatalog, ids: number[], weights: bigint[]): [number, bigint] {
  let best: [number,bigint] | undefined;
  for (const probe of c.probes) {
    const groups = Map.groupBy(ids, i=>probe.outcomes[i]);
    if (groups.size===1) continue;
    const children=Array.from(groups.values(), members=>enumerate(c,members,weights));
    const worst=probe.cost+Math.max(...children.map(v=>v[0]));
    const sum=ids.reduce((n,i)=>n+weights[i]*BigInt(probe.cost),0n)+children.reduce((n,v)=>n+v[1],0n);
    if (!best || worst<best[0] || (worst===best[0] && sum<best[1])) best=[worst,sum];
  }
  return best ?? [0,0n];
}

test("reproduces the dense solver's exact decisions and an independent enumeration", () => {
  let state=45212;
  const sample = (n:number) => { state=(Math.imul(state,1664525)+1013904223)>>>0; return (state>>>10)%n; };
  for(let k=0;k<100;k++) {
    const candidates=names(2+sample(5));
    const catalog={candidates,probes:Array.from({length:1+sample(6)},(_,i)=>({
      id:String(i),cost:1+sample(9),outcomes:candidates.map(()=>["__proto__","a,b","x"][sample(3)]),
    }))};
    const counts=candidates.map(()=>sample(7));
    const old=optimalProbePolicy(catalog,counts), next=sparseProbePolicy(catalog,counts);
    const oracle=enumerate(catalog,candidates.map((_,i)=>i),counts.map(v=>BigInt(v)+1n));
    assert.equal(next.worstCost,oracle[0]);
    assert.equal(next.expectedCost?.numerator,String(oracle[1]));
    for (const key of ["behaviorClasses","tree","worstCost","expectedCost","secondaryCriterion","status"] as const) {
      assert.deepEqual(next[key],old[key]);
    }
  }
});

test("an intractable probe family stops with a bounded receipt and offers no partial guarantee", () => {
  const candidates=names(24);
  const catalog={candidates, probes:candidates.map((id,j)=>({id,cost:1,outcomes:candidates.map((_,i)=>i===j?"yes":"no")}))};
  const result=sparseProbePolicy(catalog,candidates.map(()=>0));
  assert.equal(result.status,"unproven");
  assert.equal(result.reason,"state-limit");
  assert.equal(result.tree,null);
  assert.equal(result.worstCost,null);
  assert.equal(result.expectedCost,null);
  assert.ok(result.work.states<=result.limits.maxStates);
  assert.ok(result.work.partitionChecks<=result.limits.maxPartitionChecks);
  assert.ok(result.work.states===result.limits.maxStates || result.work.partitionChecks===result.limits.maxPartitionChecks);
});

test("the archived v1 byte contract is independent of reachable subset work accounting", () => {
  const candidates=["old-a","old-b","old-c"];
  const catalog={candidates,probes:[{id:"first",cost:2,outcomes:["x","y","z"]}]};
  const digest = createHash("sha256").update(JSON.stringify(optimalProbePolicy(catalog,[0,1,2]))).digest("hex");
  assert.equal(digest,"e8253e241b48ee9902365b81ccc7532b20507ce0b155837c70a247d902f7204a");
});

test("exactly identifies 128 behaviors from seven costly binary observations", () => {
  const candidates=names(128);
  const catalog={candidates,probes:Array.from({length:7},(_,bit)=>({
    id:String(bit), cost:1_000_000_000, outcomes:candidates.map((_,i)=>String((i>>bit)&1)),
  }))};
  const result=sparseProbePolicy(catalog,candidates.map(()=>0));
  assert.ok(result.tree?.kind==="probe");
  assert.equal(result.worstCost,7_000_000_000);
  assert.ok(result.work.states<=3**7);
  for(let i=0;i<candidates.length;i++) assert.equal(bill(catalog,result.tree,i),7_000_000_000);
});

test("the partition-work cap can independently interrupt a dense 1,024-probe catalog", () => {
  let seed=10993;
  function bit() { seed=(Math.imul(seed,1664525)+1013904223)>>>0; return String((seed>>>27)%2); }
  const candidates=names(20);
  const probes=Array.from({length:1024},(_,i)=>({id:String(i),cost:1,outcomes:candidates.map(bit)}));
  const result=sparseProbePolicy({candidates,probes},candidates.map(()=>0));
  assert.equal(result.reason,"work-limit");
  assert.equal(result.work.partitionChecks,2_000_000);
  assert.ok(result.work.states<result.limits.maxStates);
  assert.equal(result.worstCost,null);
  assert.equal(result.tree,null);
});

test("an inseparable family spends nothing and unsafe or missing prior masses are rejected", () => {
  const candidates=names(128);
  const catalog={candidates,probes:[{id:"constant",cost:1,outcomes:candidates.map(()=>"same")}]};
  const priors=candidates.map(()=>0);
  const result=sparseProbePolicy(catalog,priors);
  assert.deepEqual(result.tree,{kind:"leaf",candidates});
  assert.deepEqual(result.expectedCost,{numerator:"0",denominator:"128"});
  assert.throws(()=>sparseProbePolicy(catalog,[]),/prior counts/);
  assert.throws(()=>sparseProbePolicy(catalog,Array(128)),/prior counts/);
  for (const value of [-1,0.5,Number.MAX_SAFE_INTEGER+1,NaN,Infinity]) {
    assert.throws(()=>sparseProbePolicy(catalog,[...priors.slice(1),value]),/prior counts/);
  }
});

test("outside the supported 128 distinct behaviors there is no proof", () => {
  const candidates=names(129);
  const result=sparseProbePolicy({candidates,probes:[{id:"class-id",cost:1,outcomes:candidates}]},candidates.map(()=>0));
  assert.equal(result.reason,"class-limit");
  assert.deepEqual(result.work,{states:0,partitionChecks:0});
  assert.equal(result.worstCost,null);
});
