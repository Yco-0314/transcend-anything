import assert from "node:assert/strict";
import { test } from "node:test";
import { optimalProbePolicy, type PolicyNode } from "../src/probe-optimal.ts";
import { planProbe, type ProbeCatalog } from "../src/probe-planner.ts";

function trace(catalog: ProbeCatalog, root: PolicyNode, index: number) {
  let node = root, spent = 0;
  while (node.kind === "probe") {
    const probe = catalog.probes.find(p => p.id === node.nextProbe);
    assert.ok(probe);
    assert.equal(node.cost, probe.cost);
    const outcome = probe.outcomes[index];
    const branch = node.branches.find(b => b.outcome === outcome);
    assert.ok(branch);
    node = branch.node;
    spent += probe.cost;
  }
  assert.ok(node.candidates.includes(catalog.candidates[index]));
  return spent;
}

const trap: ProbeCatalog = { candidates:["a","b","c"], probes:[
  { id:"cheap", cost:1, outcomes:["one","rest","rest"] },
  { id:"complete", cost:3, outcomes:["a","b","c"] },
] };

test("proves a guarantee greedy misses and exposes every realized branch", () => {
  assert.equal(planProbe(trap,[],[0,0,0],"balanced",3).next?.probe,"cheap");
  assert.equal(planProbe(trap,[{probe:"cheap",outcome:"rest"}],[0,0,0],"balanced",3).status,"budget-exhausted");
  const policy = optimalProbePolicy(trap,[0,0,0]);
  assert.equal(policy.status,"proven");
  assert.equal(policy.worstCost,3);
  assert.deepEqual(policy.expectedCost,{numerator:"9",denominator:"3"});
  assert.ok(policy.tree?.kind === "probe");
  assert.equal(policy.tree.nextProbe,"complete");
  assert.deepEqual(trap.candidates.map((_,i) => trace(trap,policy.tree!,i)),[3,3,3]);
});

test("merges behaviorally equivalent identities without losing their prior mass", () => {
  const catalog = {candidates:["a","also-a","b"],probes:[
    {id:"earlier",cost:5,outcomes:["x","x","y"]},
    {id:"__proto__",cost:1,outcomes:["1,2","1,2","constructor"]},
    {id:"other-labels",cost:1,outcomes:["toString","toString","different"]},
  ]};
  const report = optimalProbePolicy(catalog,[2,4,0]);
  assert.deepEqual(report.behaviorClasses,[["a","also-a"],["b"]]);
  assert.deepEqual(report.expectedCost,{numerator:"9",denominator:"9"});
  assert.ok(report.tree?.kind === "probe");
  assert.equal(report.tree.nextProbe,"__proto__");
  assert.deepEqual(report.tree.branches[0].node,{kind:"leaf",candidates:["a","also-a"]});
  const equivalent = optimalProbePolicy({...catalog,probes:[]},[2,4,0]);
  assert.deepEqual(equivalent.tree,{kind:"leaf",candidates:catalog.candidates});
  assert.equal(equivalent.worstCost,0);
});

test("prior mass chooses among equal minimax policies using exact weighted costs", () => {
  const catalog = {candidates:["x","y","z"],probes:["x","y","z"].map((id,i) => ({
    id, cost:1, outcomes:[0,1,2].map(j => j===i ? "yes" : "no"),
  }))};
  const uniform = optimalProbePolicy(catalog,[0,0,0]);
  const weighted = optimalProbePolicy(catalog,[0,0,10]);
  assert.ok(uniform.tree?.kind==="probe" && weighted.tree?.kind==="probe");
  assert.equal(uniform.tree.nextProbe,"x");
  assert.equal(weighted.tree.nextProbe,"z");
  assert.deepEqual(weighted.expectedCost,{numerator:"15",denominator:"13"});
  assert.equal(weighted.worstCost,2);
});

// Enumerate all distinct root choices without sharing solver states or relying on bit masks.
function exhaustive(catalog: ProbeCatalog, indices: number[], weights: bigint[]): {worst:number; sum:bigint} {
  const forks = [];
  for (const probe of catalog.probes) {
    const grouped = Map.groupBy(indices,i => probe.outcomes[i]);
    if (grouped.size === 1) continue;
    const children = Array.from(grouped.values(), branch => exhaustive(catalog,branch,weights));
    const weight = indices.reduce((acc,i) => acc+weights[i],0n);
    forks.push({worst:probe.cost+Math.max(...children.map(n=>n.worst)),
      sum:weight*BigInt(probe.cost)+children.reduce((acc,n)=>acc+n.sum,0n)});
  }
  return forks.sort((a,b)=>a.worst-b.worst || (a.sum<b.sum ? -1 : a.sum>b.sum ? 1 : 0))[0] ?? {worst:0,sum:0n};
}

test("agrees with independent exhaustive multiway trees with costs, ties and repeated behaviors", () => {
  let state = 87513;
  const next = (n:number) => {state = (Math.imul(state,1664525)+1013904223)>>>0; return (state>>>12)%n;};
  for (let sample=0;sample<60;sample++) {
    const candidates=Array.from({length:2+next(4)},(_,i)=>String(i));
    const probes=Array.from({length:2+next(4)},(_,i)=>({
      id:String(i),cost:1+next(7),outcomes:candidates.map(()=>String(next(3))),
    }));
    const catalog={candidates,probes};
    const counts=candidates.map(()=>next(8)), mass=counts.map(v=>BigInt(v)+1n);
    const truth=exhaustive(catalog,candidates.map((_,i)=>i),mass);
    const result=optimalProbePolicy(catalog,counts);
    assert.equal(result.worstCost,truth.worst);
    assert.equal(result.expectedCost?.numerator,String(truth.sum));
    assert.ok(result.tree);
    const bills=candidates.map((_,i)=>trace(catalog,result.tree!,i));
    assert.equal(Math.max(...bills),truth.worst);
    assert.equal(bills.reduce((acc,w,i)=>acc+BigInt(w)*mass[i],0n),truth.sum);
  }
});

test("reports an explicit unknown when the behavior-class or partition-work proof limit is reached", () => {
  const candidates=Array.from({length:13},(_,i)=>String(i));
  const above=optimalProbePolicy({candidates,probes:[{id:"one",cost:1,outcomes:candidates}]},candidates.map(()=>0));
  assert.equal(above.reason,"class-limit");
  assert.equal(above.worstCost,null);
  assert.equal(above.tree,null);
  const dozen=candidates.slice(0,12);
  const probes=Array.from({length:1024},(_,i)=>({id:String(i),cost:1,outcomes:dozen.map((_,j)=>
    String((Math.imul(i+1,1031) >>> j) & 1))}));
  const bounded=optimalProbePolicy({candidates:dozen,probes},dozen.map(()=>0));
  assert.equal(bounded.status,"unproven");
  assert.equal(bounded.reason,"work-limit");
  assert.equal(bounded.expectedCost,null);
  assert.ok(bounded.work.partitionChecks<=bounded.limits.maxPartitionChecks);
});

test("names its subtree tie-breaker when a root budget has slack in some branches", () => {
  const rows = ["212112", "112021", "112001", "111221", "021212"];
  const costs = [5, 4, 4, 1, 5];
  const catalog = {candidates:["a","b","c","d","e","f"], probes:rows.map((r,i) => ({
    id:String(i), cost:costs[i], outcomes:Array.from(r),
  }))};
  const weights=[5,8,5,1,4,6];
  const report=optimalProbePolicy(catalog,weights.map(m=>m-1));
  assert.equal(report.worstCost,10);
  assert.equal(report.expectedCost?.numerator,"277");
  assert.equal(report.secondaryCriterion,"minimum-weighted-cost-among-subtree-minimax-policies");
  // An independent budget-constrained tree can spend more on a formerly shorter side
  // and reduce the weighted sum, while still respecting the same global bound.
  function withSlack(indices: number[], remaining: number): number {
    if (indices.length === 1) return 0;
    let min=Infinity;
    for (const p of catalog.probes) {
      if (p.cost>remaining) continue;
      const children=Map.groupBy(indices,i=>p.outcomes[i]);
      if (children.size<=1) continue;
      const spent=indices.reduce((acc,i)=>acc+weights[i]*p.cost,0);
      const future=Array.from(children.values(),g=>withSlack(g,remaining-p.cost));
      min=Math.min(min,spent+future.reduce((a,b)=>a+b,0));
    }
    return min;
  }
  assert.equal(withSlack([0,1,2,3,4,5],10),258);
});

test("multiplies large validated costs and masses exactly", () => {
  const cost=1_000_000_000, large=Number.MAX_SAFE_INTEGER;
  const report=optimalProbePolicy({candidates:["a","b"],probes:[{id:"separate",cost,outcomes:["a","b"]}]},[large,large]);
  const denominator=(BigInt(large)+1n)*2n;
  assert.deepEqual(report.expectedCost,{numerator:String(denominator*BigInt(cost)),denominator:String(denominator)});
});
