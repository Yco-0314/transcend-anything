import type { PolicyNode } from "./probe-optimal.ts";
import { describeProbeChoice, filterProbeObservations, type ProbeCatalog } from "./probe-planner.ts";

type Reachable = {
  count: number;
  firstIndex: number;
  mass: bigint;
  weightedCost: bigint;
  worstCost: number;
  next: ReturnType<typeof describeProbeChoice> | null;
};

/** Executes a tree previously verified against this exact catalog. Every identity occurs in
 * precisely one leaf; the checked branches already describe its outcomes. One traversal of
 * at most 4,096 checked nodes, depth 128, and 128 leaf identities computes the conditional
 * cost. Redundant questions predicted to have one possible answer are free to bypass. */
export function planWitness(catalog: ProbeCatalog, observations: {probe:string;outcome:string}[],
    counts: number[], budget: number, tree: PolicyNode) {
  const filtered = filterProbeObservations(catalog, observations, budget);
  const {candidates, surviving, spent, remaining, predictionComparisons} = filtered;
  const base = {candidates, spent, remaining, predictionComparisons};
  const work = {nodes: 0, leafCandidates: 0};
  const origin = {source: "checked-witness" as const, work};
  if (!surviving.length) return {...base,status:"contradiction" as const,next:null,
    guarantee:{...origin,worstCost:null,expectedCost:null}};

  if (counts.length !== catalog.candidates.length) throw new Error("Invalid candidate prior counts.");
  const eligible = new Map<string, {index:number; mass:bigint}>();
  for (const i of surviving) {
    if (!Number.isSafeInteger(counts[i]) || counts[i] < 0) throw new Error("Invalid candidate prior counts.");
    eligible.set(catalog.candidates[i], {index:i, mass:BigInt(counts[i])+1n});
  }
  if (surviving.length === 1) return {...base,status:"identified" as const,next:null,
    guarantee:{...origin,worstCost:0,expectedCost:{numerator:"0",denominator:String(eligible.get(candidates[0])!.mass)}}};

  function prune(node: PolicyNode): Reachable | null {
    work.nodes++;
    if (node.kind === "leaf") {
      let count = 0, firstIndex = Infinity, mass = 0n;
      for (const id of node.candidates) {
        work.leafCandidates++;
        const item = eligible.get(id);
        if (!item) continue;
        count++;
        mass += item.mass;
        firstIndex = Math.min(firstIndex,item.index);
      }
      return count ? {count, firstIndex, mass, weightedCost:0n, worstCost:0, next:null} : null;
    }
    const live: {outcome:string; child:Reachable}[] = [];
    for (const branch of node.branches) {
      const child = prune(branch.node);
      if (child) live.push({outcome:branch.outcome, child});
    }
    if (!live.length) return null;
    if (live.length === 1) return live[0].child;
    // First catalog appearance determines branch display order, even for reordered hand-written trees.
    live.sort((a,b) => a.child.firstIndex-b.child.firstIndex);
    let count = 0, mass = 0n, sumSquared = 0n, weightedCost = 0n, maxChild = 0;
    const branches = new Map<string,{count:number;mass:bigint}>();
    for (const {outcome,child} of live) {
      count += child.count;
      mass += child.mass;
      sumSquared += child.mass*child.mass;
      weightedCost += child.weightedCost;
      maxChild = Math.max(maxChild,child.worstCost);
      branches.set(outcome,{count:child.count,mass:child.mass});
    }
    const squaredMass = mass*mass;
    const next = describeProbeChoice({id:node.nextProbe,cost:node.cost}, branches, squaredMass-sumSquared, squaredMass);
    return {count, firstIndex:live[0].child.firstIndex, mass, weightedCost:weightedCost+mass*BigInt(node.cost),
      worstCost:node.cost+maxChild, next};
  }

  const result = prune(tree);
  if (result?.count !== surviving.length) throw new Error("Checked policy and catalog identities differ.");
  const guarantee = {...origin,worstCost:result.worstCost,
    expectedCost:{numerator:String(result.weightedCost),denominator:String(result.mass)}};
  if (!result.next) return {...base,status:"equivalent-on-catalog" as const,next:null,guarantee};
  if (result.worstCost > remaining) return {...base,status:"insufficient-witness-budget" as const,next:null,guarantee};
  return {...base,status:"probe" as const,next:result.next,guarantee};
}
