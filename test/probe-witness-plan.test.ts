import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProbeCatalog } from "../src/probe-planner.ts";
import type { PolicyNode } from "../src/probe-optimal.ts";
import { planWitness } from "../src/probe-witness-plan.ts";

type Answer = {probe: string; outcome: string};
const ids = ["a", "alias-a", "b", "c", "d"];
const catalog: ProbeCatalog = {candidates: ids, probes: [
  {id:"root", cost:3, outcomes:["0","0","0","1","1"]},
  {id:"second", cost:2, outcomes:["l","l","r","l","r"]},
  {id:"constant", cost:7, outcomes:ids.map(()=>"x")},
  {id:"off-tree", cost:1, outcomes:["u","u","v","u","w"]},
]};
const leaf = (...candidates: string[]): PolicyNode => ({kind:"leaf",candidates});
const fork = (nextProbe: string, cost: number, branches: [string,PolicyNode][]): PolicyNode =>
  ({kind:"probe",nextProbe,cost,branches:branches.map(([outcome,node])=>({outcome,node}))});
const left = fork("second",2,[["r",leaf("b")],["l",leaf("alias-a","a")]]);
const right = fork("second",2,[["r",leaf("d")],["l",leaf("c")]]);
const repeat = fork("root",3,[["0",left]]);
const tree = fork("constant",7,[["x",fork("root",3,[["1",right],["0",repeat]])]]);
const counts = [5,1,1,0,2];

test("charges every acquired observation and skips certain, repeated and previously answered witness nodes", () => {
  const first = planWitness(catalog, [], counts, 5, tree);
  assert.equal(first.status,"probe");
  assert.deepEqual(first.next,{probe:"root",cost:3,branches:[{outcome:"0",count:3,mass:"10"},{outcome:"1",count:2,mass:"4"}],
    score:{numerator:"80",denominator:"588"}});
  assert.equal(first.guarantee.source,"checked-witness");
  assert.equal(first.guarantee.worstCost,5);
  assert.deepEqual(first.guarantee.expectedCost,{numerator:"70",denominator:"14"});
  const prior=[{probe:"second",outcome:"l"},{probe:"constant",outcome:"x"},{probe:"second",outcome:"l"}];
  const prepaid=planWitness(catalog,prior,counts,14,tree);
  assert.deepEqual([prepaid.spent,prepaid.remaining,prepaid.next?.probe,prepaid.guarantee.worstCost],[11,3,"root",3]);
  assert.deepEqual(prepaid.guarantee.expectedCost,{numerator:"27",denominator:"9"});
  const final=planWitness(catalog,[...prior,{probe:"root",outcome:"0"}],counts,14,tree);
  assert.equal(final.status,"equivalent-on-catalog");
  assert.deepEqual(final.candidates,["a","alias-a"]);
  assert.deepEqual(final.guarantee.expectedCost,{numerator:"0",denominator:"8"});
  assert.equal(final.spent,14);
});

test("off-tree responses prune the conditional policy, correctly preserving full-catalog aliases", () => {
  const s=planWitness(catalog,[{probe:"off-tree",outcome:"u"}],counts,4,tree);
  assert.deepEqual([s.spent,s.remaining,s.guarantee.worstCost,s.next?.probe],[1,3,3,"root"]);
  assert.deepEqual(s.next?.branches,[{outcome:"0",count:2,mass:"8"},{outcome:"1",count:1,mass:"1"}]);
  const single=planWitness(catalog,[{probe:"off-tree",outcome:"w"}],counts,1,tree);
  assert.equal(single.status,"identified");
  assert.deepEqual(single.candidates,["d"]);
  assert.deepEqual(single.guarantee.expectedCost,{numerator:"0",denominator:"3"});
  const bad=planWitness(catalog,[{probe:"root",outcome:"1"},{probe:"root",outcome:"0"}],counts,6,tree);
  assert.equal(bad.status,"contradiction");
  assert.deepEqual([bad.guarantee.worstCost,bad.guarantee.expectedCost,bad.spent,bad.next],[null,null,6,null]);
  assert.equal(planWitness(catalog,[{probe:"off-tree",outcome:"outside"}],counts,1,tree).status,"contradiction");
  assert.throws(()=>planWitness(catalog,[{probe:"unknown",outcome:"x"}],counts,100,tree),/unknown probe/i);
  assert.throws(()=>planWitness(catalog,[{probe:"root",outcome:"1"}],counts,1,tree),/budget/);
});

test("a checked policy can be unaffordable while a different catalog probe fits", () => {
  const c={...catalog,probes:[...catalog.probes,{id:"direct",cost:1,outcomes:["a","a","b","c","d"]}]};
  const r=planWitness(c,[],counts,1,tree);
  assert.equal(r.status,"insufficient-witness-budget");
  assert.equal(r.guarantee.worstCost,5);
  assert.equal(r.next,null);
  assert.equal(r.guarantee.source,"checked-witness");
});

function independentSimulation(c:ProbeCatalog, root:PolicyNode, evidence:Answer[], target:number) {
  const price=new Map(c.probes.map(p=>[p.id,p]));
  let live=c.candidates.map((_,i)=>i).filter(i=>evidence.every(({probe,outcome})=>price.get(probe)!.outcomes[i]===outcome));
  let node=root, spent=0, first:string|null=null;
  while (node.kind==="probe" && live.length>1) {
    const p=price.get(node.nextProbe)!;
    const value=p.outcomes[target];
    if (new Set(live.map(i=>p.outcomes[i])).size>1) {
      first ??= p.id;
      spent+=p.cost;
      live=live.filter(i=>p.outcomes[i]===value);
    }
    node=node.branches.find(b=>b.outcome===value)!.node;
  }
  return {first,spent};
}

test("matches independent target-by-target execution after every pair of possible presampled observations", () => {
  const evidence:Answer[]=catalog.probes.flatMap(p=>Array.from(new Set(p.outcomes),outcome=>({probe:p.id,outcome})));
  const groups=[[],...evidence.map(a=>[a]),...evidence.flatMap(a=>evidence.map(b=>[a,b]))];
  const huge=[...counts];huge[0]=Number.MAX_SAFE_INTEGER;
  for(const prior of groups){
    const f=planWitness(catalog,prior,huge,100,tree);
    const live=ids.map((_,i)=>i).filter(i=>prior.every(a=>catalog.probes.find(p=>p.id===a.probe)!.outcomes[i]===a.outcome));
    const paths=live.map(i=>independentSimulation(catalog,tree,prior,i));
    assert.deepEqual(f.candidates,live.map(i=>ids[i]));
    assert.equal(f.guarantee.worstCost,paths.length?Math.max(...paths.map(p=>p.spent)):null);
    if(!live.length){assert.equal(f.next,null);continue;}
    const weights=live.map(i=>BigInt(huge[i])+1n);
    assert.deepEqual(f.guarantee.expectedCost,{
      numerator:String(paths.reduce((sum,p,i)=>sum+BigInt(p.spent)*weights[i],0n)),
      denominator:String(weights.reduce((a,b)=>a+b,0n)),
    });
    assert.ok(paths.every(p=>p.first===(f.next?.probe??null)));
    const prepaid=prior.reduce((sum,a)=>sum+catalog.probes.find(p=>p.id===a.probe)!.cost,0);
    assert.equal(f.spent,prepaid);
    if(f.guarantee.worstCost){
      assert.equal(planWitness(catalog,prior,huge,prepaid+f.guarantee.worstCost-1,tree).status,"insufficient-witness-budget");
    }
  }
});

test("executes a 128-behavior linear witness with bounded tree work although exact planning can exhaust its cap", () => {
  const names=Array.from({length:128},(_,i)=>'candidate-'+i);
  const probes=names.slice(0,-1).map((name,i)=>({id:name,cost:1,outcomes:names.map((_,j)=>j===i?'yes':'no')}));
  let policy=leaf(names[127]);
  for(let i=126;i>=0;i--)policy=fork(names[i],1,[['yes',leaf(names[i])],['no',policy]]);
  const r=planWitness({candidates:names,probes},[],names.map(()=>0),127,policy);
  assert.equal(r.guarantee.worstCost,127);
  assert.deepEqual(r.guarantee.expectedCost,{numerator:'8255',denominator:'128'});
  assert.equal(r.guarantee.work.nodes,255);
  assert.equal(r.guarantee.work.leafCandidates,128);
});

test("a cheap likely leaf changes expected future cost while the mixed branch still sets the budget", () => {
  const c={candidates:["a","b","c","alias-c"],probes:[
    {id:"gate",cost:2,outcomes:["a","other","other","other"]},
    {id:"expensive",cost:7,outcomes:["u","b","c","c"]},
  ]};
  const p=fork("gate",2,[["a",leaf("a")],["other",
    fork("expensive",7,[["b",leaf("b")],["c",leaf("alias-c","c")]])]]);
  const prior=[9,0,0,1];
  const all=planWitness(c,[],prior,8,p);
  assert.equal(all.status,"insufficient-witness-budget");
  assert.equal(all.guarantee.worstCost,9);
  assert.deepEqual(all.guarantee.expectedCost,{numerator:"56",denominator:"14"});
  const expensive=planWitness(c,[{probe:"gate",outcome:"other"}],prior,9,p);
  assert.equal(expensive.next?.probe,"expensive");
  assert.equal(expensive.guarantee.worstCost,7);
  assert.deepEqual(expensive.guarantee.expectedCost,{numerator:"28",denominator:"4"});
});
