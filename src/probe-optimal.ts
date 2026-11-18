import type { ProbeCatalog } from "./probe-planner.ts";

export type PolicyNode =
  | { kind: "leaf"; candidates: string[] }
  | { kind: "probe"; nextProbe: string; cost: number; branches: {outcome: string; node: PolicyNode}[] };

const limits = {maxBehaviorClasses: 12, maxStates: 4095, maxPartitionChecks: 2_000_000} as const;
const secondaryCriterion = "minimum-weighted-cost-among-subtree-minimax-policies";
type Partition = { probe: ProbeCatalog["probes"][number]; index: number; branches: Map<string, number> };
type Choice = { worst: number; weighted: bigint; split: Partition | null };

function behaviorClasses(catalog: ProbeCatalog) {
  const grouped = new Map<string, number[]>();
  for (let i = 0; i < catalog.candidates.length; i++) {
    const signature = JSON.stringify(catalog.probes.map(probe => probe.outcomes[i]));
    const group = grouped.get(signature);
    if (group) group.push(i);
    else grouped.set(signature, [i]);
  }
  return Array.from(grouped.values());
}

function distinctPartitions(catalog: ProbeCatalog, classes: number[][]) {
  const cheapest = new Map<string, Partition>();
  for (const [index, probe] of catalog.probes.entries()) {
    const branches = new Map<string, number>();
    for (const [c, ids] of classes.entries()) {
      const label = probe.outcomes[ids[0]];
      branches.set(label, (branches.get(label) ?? 0) | (1 << c));
    }
    if (branches.size <= 1) continue;
    // The outcome labels change the action to take after an answer. The class partition
    // alone determines the guarantee and weighted cost, even in a child subset.
    const key = Array.from(branches.values()).sort((a,b) => a-b).join(",");
    const prior = cheapest.get(key);
    if (!prior || probe.cost < prior.probe.cost) cheapest.set(key, {probe, index, branches});
  }
  return Array.from(cheapest.values()).sort((a,b) => a.index-b.index);
}

/** Exact worst-case cost for distinguishing the complete observable behaviors of a validated finite catalog.
 * Among policies minimax at every subtree, minimize expected cost using one prior count per identity plus history. */
export function optimalProbePolicy(catalog: ProbeCatalog, priorCounts: number[]) {
  if (!catalog.candidates.length || priorCounts.length !== catalog.candidates.length
      || priorCounts.some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid candidate prior counts.");
  const classes = behaviorClasses(catalog);
  const names = classes.map(indices => indices.map(i => catalog.candidates[i]));
  const work = { states: 0, partitionChecks: 0 };
  const common = {behaviorClasses: names, secondaryCriterion, limits, work};
  const unproven = (reason: "class-limit" | "work-limit") => ({
    ...common, status: "unproven" as const, reason, worstCost: null, expectedCost: null, tree: null,
  });
  if (classes.length > limits.maxBehaviorClasses) return unproven("class-limit");
  const partitions = distinctPartitions(catalog, classes);
  const classMass = classes.map(ids => ids.reduce((sum,i) => sum + BigInt(priorCounts[i]) + 1n, 0n));
  const full = (1 << classes.length) - 1;
  const choices: Choice[] = [];
  const mass: bigint[] = [0n];

  // Every nonempty proper submask is a smaller positive integer and is already solved.
  // Distinct full-domain behavior classes guarantee a nonconstant probe for every nonsingleton.
  for (let mask = 1; mask <= full; mask++) {
    work.states++;
    const bit = mask & -mask;
    mass[mask] = mass[mask ^ bit] + classMass[31 - Math.clz32(bit)];
    if (mask === bit) {
      choices[mask] = {worst: 0, weighted: 0n, split: null};
      continue;
    }
    let best: Choice | undefined;
    for (const partition of partitions) {
      let worstChild = 0, sum = 0n, separated = false;
      for (const branch of partition.branches.values()) {
        if (work.partitionChecks === limits.maxPartitionChecks) return unproven("work-limit");
        work.partitionChecks++;
        const child = mask & branch;
        if (child === mask) break;
        if (!child) continue;
        separated = true;
        worstChild = Math.max(worstChild, choices[child].worst);
        sum += choices[child].weighted;
      }
      if (!separated) continue;
      const cost = partition.probe.cost;
      const worst = cost + worstChild;
      const weighted = mass[mask] * BigInt(cost) + sum;
      if (!best || worst < best.worst || (worst === best.worst && weighted < best.weighted)) {
        best = {worst, weighted, split: partition};
      }
    }
    if (!best) throw new Error("Distinct probe behavior classes lack a separating probe.");
    choices[mask] = best;
  }
  function tree(mask: number): PolicyNode {
    const split = choices[mask].split;
    if (!split) return {kind: "leaf", candidates: names[31 - Math.clz32(mask)]};
    const branches: {outcome: string; node: PolicyNode}[] = [];
    for (const [outcome, group] of split.branches) {
      const child = mask & group;
      if (child) branches.push({outcome, node: tree(child)});
    }
    return {kind: "probe", nextProbe: split.probe.id, cost: split.probe.cost, branches};
  }
  return {...common, status: "proven" as const, reason: null, worstCost: choices[full].worst,
    expectedCost: {numerator: String(choices[full].weighted), denominator: String(mass[full])}, tree: tree(full)};
}

const sparseLimits = {maxBehaviorClasses: 128, maxStates: 16_384, maxPartitionChecks: 2_000_000} as const;
type SparsePartition = {probe: ProbeCatalog["probes"][number]; index: number; branches: Map<string, bigint>};
type SparseChoice = {worst: number; weighted: bigint; split: SparsePartition | null};

function sparsePartitions(catalog: ProbeCatalog, classes: number[][], bits: bigint[]) {
  const cheapest = new Map<string, SparsePartition>();
  for (const [index, probe] of catalog.probes.entries()) {
    const branches = new Map<string, bigint>();
    for (const [c, ids] of classes.entries()) {
      const answer = probe.outcomes[ids[0]];
      branches.set(answer, (branches.get(answer) ?? 0n) | bits[c]);
    }
    if (branches.size <= 1) continue;
    const key = Array.from(branches.values(), mask => mask.toString(16)).sort().join(",");
    const prev = cheapest.get(key);
    if (!prev || probe.cost < prev.probe.cost) cheapest.set(key, {probe, index, branches});
  }
  // Try inexpensive, highly distinguishing probes early to obtain a feasible bound.
  // Explicit original indices below preserve the public tie rule across this search order.
  return Array.from(cheapest.values()).sort((a,b) =>
    a.probe.cost-b.probe.cost || b.branches.size-a.branches.size || a.index-b.index);
}

/** Solves only candidate subsets reached by actual catalog partitions. Input has the same
 * validated dimensions and positive costs as a probe session. Work counts first-time subset
 * visits and branch intersections during proof search. A capped search returns no certificate. */
export function sparseProbePolicy(catalog: ProbeCatalog, priorCounts: number[]) {
  if (!catalog.candidates.length || priorCounts.length !== catalog.candidates.length
      || Array.from(priorCounts).some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid candidate prior counts.");
  const classes = behaviorClasses(catalog);
  const names = classes.map(indices => indices.map(i => catalog.candidates[i]));
  const work = {states: 0, partitionChecks: 0};
  const common = {behaviorClasses: names, secondaryCriterion, limits: sparseLimits, work};
  const unproven = (reason: "class-limit" | "state-limit" | "work-limit") => ({
    ...common, status: "unproven" as const, reason, worstCost: null, expectedCost: null, tree: null,
  });
  if (classes.length > sparseLimits.maxBehaviorClasses) return unproven("class-limit");

  const bits = classes.map((_,i) => 1n << BigInt(i));
  const classMass = classes.map(ids => ids.reduce((sum,i) => sum+BigInt(priorCounts[i])+1n, 0n));
  const singles = new Map(bits.map((bit,i) => [bit,i]));
  const totalMass = classMass.reduce((sum,m) => sum+m, 0n);
  const full = (1n << BigInt(classes.length))-1n;
  const partitions = sparsePartitions(catalog,classes,bits);
  const memo = new Map<bigint,SparseChoice>();
  let exhausted: "state-limit" | "work-limit" = "work-limit";

  function solve(mask: bigint): SparseChoice | undefined {
    const cached = memo.get(mask);
    if (cached) return cached;
    if (work.states === sparseLimits.maxStates) {
      exhausted = "state-limit";
      return undefined;
    }
    work.states++;
    if (singles.has(mask)) {
      const leaf = {worst: 0, weighted: 0n, split: null};
      memo.set(mask,leaf);
      return leaf;
    }
    let mass = 0n;
    for (let i=0; i<bits.length; i++) if (mask & bits[i]) mass += classMass[i];

    let best: {worst: number; weighted: bigint; split: SparsePartition} | undefined;
    for (const partition of partitions) {
      const cost = partition.probe.cost;
      if (best && cost > best.worst) break;
      const children: bigint[] = [];
      for (const branch of partition.branches.values()) {
        if (work.partitionChecks === sparseLimits.maxPartitionChecks) return undefined;
        work.partitionChecks++;
        const child = mask & branch;
        if (child === mask) break;
        if (child) children.push(child);
      }
      if (children.length < 2) continue;
      // An additional observation on even one nonsingleton makes this probe strictly
      // worse when its price alone already consumes the incumbent worst-case cost.
      if (best && cost === best.worst && children.some(child => !singles.has(child))) continue;

      let worst = cost, weighted = mass*BigInt(cost);
      for (const child of children) {
        const result = solve(child);
        if (!result) return undefined;
        worst = Math.max(worst, cost+result.worst);
        weighted += result.weighted;
        if (best && worst > best.worst) break;
      }
      if (!best || worst < best.worst || (worst === best.worst && (weighted < best.weighted
          || (weighted === best.weighted && partition.index < best.split.index)))) {
        best = {worst, weighted, split: partition};
      }
    }
    if (!best) throw new Error("Distinct probe behavior classes lack a separating probe.");
    memo.set(mask,best);
    return best;
  }

  const result = solve(full);
  if (!result) return unproven(exhausted);
  function tree(mask: bigint): PolicyNode {
    const index = singles.get(mask);
    if (index !== undefined) return {kind: "leaf", candidates: names[index]};
    const split = memo.get(mask)!.split!;
    const branches: {outcome: string; node: PolicyNode}[] = [];
    for (const [outcome, group] of split.branches) {
      const child = mask & group;
      if (child) branches.push({outcome,node:tree(child)});
    }
    return {kind: "probe",nextProbe: split.probe.id,cost: split.probe.cost,branches};
  }
  return {...common, status: "proven" as const, reason: null, worstCost: result.worst,
    expectedCost: {numerator: String(result.weighted),denominator: String(totalMass)}, tree: tree(full)};
}
