export type ProbeCatalog = {
  candidates: string[];
  probes: { id: string; cost: number; outcomes: string[] }[];
};

type Strategy = "first" | "balanced" | "learned";
type Branch = { count: number; mass: bigint };
type Partition = { probe: ProbeCatalog["probes"][number]; branches: Map<string, Branch>; gain: bigint };
type NextProbe = {
  probe: string; cost: number;
  branches: { outcome: string; count: number; mass: string }[];
  score: { numerator: string; denominator: string };
};
export type ProbePlan = {
  candidates: string[];
  spent: number;
  remaining: number;
  predictionComparisons: number;
} & (
  | { status: "probe"; next: NextProbe }
  | { status: "identified" | "equivalent-on-catalog" | "contradiction" | "budget-exhausted"; next: null }
);

/** Accounts for each acquired answer, including repeated purchases, and keeps only compatible identities. */
export function filterProbeObservations(catalog: ProbeCatalog, observations: {probe:string;outcome:string}[], budget: number) {
  const byId = new Map(catalog.probes.map(probe => [probe.id, probe]));
  const observed = new Map<string, string>();
  let spent = 0, predictionComparisons = 0;
  let surviving = catalog.candidates.map((_, i) => i);
  for (const { probe: id, outcome } of observations) {
    const probe = byId.get(id);
    if (!probe) throw new Error("Unknown probe in observations.");
    if (probe.cost > budget - spent) throw new Error("Observed probe costs exceed the supplied total budget.");
    spent += probe.cost;
    if (observed.has(id)) {
      if (observed.get(id) !== outcome) surviving = [];
    } else {
      observed.set(id, outcome);
      surviving = surviving.filter(i => {
        predictionComparisons++;
        return probe.outcomes[i] === outcome;
      });
    }
  }
  const candidates = surviving.map(i => catalog.candidates[i]);
  const remaining = budget - spent;
  return {surviving, observed, candidates, remaining, spent, predictionComparisons};
}

export function describeProbeChoice(probe: {id:string;cost:number}, branches: Map<string,Branch>, gain: bigint, squaredMass: bigint): NextProbe {
  return {
    probe: probe.id, cost: probe.cost,
    branches: Array.from(branches, ([outcome, b]) => ({ outcome, count: b.count, mass: String(b.mass) })),
    score: { numerator: String(gain), denominator: String(squaredMass * BigInt(probe.cost)) },
  };
}

/** Plans one observation on a validated finite catalog. Scores measure one-step elimination per cost unit.
 * predictionComparisons counts candidate outcome cells read, including the replay of earlier observations. */
export function planProbe(catalog: ProbeCatalog, observations: { probe: string; outcome: string }[], priorCounts: number[],
  strategy: Strategy, budget: number): ProbePlan {
  const filtered = filterProbeObservations(catalog, observations, budget);
  const {surviving, observed, candidates, remaining, spent} = filtered;
  let {predictionComparisons} = filtered;
  if (surviving.length <= 1) {
    return { status: surviving.length ? "identified" : "contradiction", candidates, spent, remaining, predictionComparisons, next: null };
  }
  const weights = surviving.map(i => strategy === "learned" ? BigInt(priorCounts[i]) + 1n : 1n);
  const squaredMass = weights.reduce((sum, w) => sum + w, 0n) ** 2n;
  let choice: Partition | null = null;
  for (const probe of catalog.probes) {
    if (observed.has(probe.id) || probe.cost > remaining) continue;
    const branches = new Map<string, Branch>();
    for (let index = 0; index < candidates.length; index++) {
      const outcome = probe.outcomes[surviving[index]];
      predictionComparisons++;
      const branch = branches.get(outcome);
      if (branch) {
        branch.count++;
        branch.mass += weights[index];
      } else {
        branches.set(outcome, { count: 1, mass: weights[index] });
      }
    }
    if (branches.size > 1) {
      let gain = squaredMass;
      for (const branch of branches.values()) gain -= branch.mass ** 2n;
      // The common total squared mass cancels. Strict comparison keeps catalog order on a tie.
      if (!choice || gain * BigInt(choice.probe.cost) > choice.gain * BigInt(probe.cost)) {
        choice = { probe, branches, gain };
      }
      if (strategy === "first") break;
    }
  }
  if (!choice) {
    // Observed probes and affordable probes were already constant on these survivors.
    // The first distinguishing outcome in the remaining catalog proves a budget block.
    for (const probe of catalog.probes) {
      if (observed.has(probe.id) || probe.cost <= remaining) continue;
      const first = probe.outcomes[surviving[0]];
      predictionComparisons++;
      for (let i = 1; i < surviving.length; i++) {
        predictionComparisons++;
        if (probe.outcomes[surviving[i]] !== first) {
          return { status: "budget-exhausted", candidates, spent, remaining, predictionComparisons, next: null };
        }
      }
    }
    return { status: "equivalent-on-catalog", candidates, spent, remaining, predictionComparisons, next: null };
  }
  const { probe, branches, gain } = choice;
  const next = describeProbeChoice(probe, branches, gain, squaredMass);
  return { status: "probe", candidates, spent, remaining, predictionComparisons, next };
}
