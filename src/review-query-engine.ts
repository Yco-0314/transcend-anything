import { isDeepStrictEqual } from "node:util";
import {
  executeImprovement, isImprovementDomain, validateImprovementArtifact, validateImprovementCases, type ImprovementDomain,
} from "./improvement-domains.ts";
import { inputIdentity } from "./improvement-identity.ts";

type Candidate = { id: string; artifact: unknown };
type Known = { id: string; input: unknown; expected: unknown };
type PoolRow = { id: string; input: unknown; cost: number };
type Group = { valueSha256: string; candidateIds: string[] };
type Selection = { id: string; cost: number; guaranteedEliminations: number; groups: Group[] };
type Work = { knownExecutions: number; poolExecutions: number; failedExecutions: number;
  completedPoolInputs: number; failedPoolInputs: number };

export type ReviewQueryResult = {
  status: "review" | "none-consistent" | "one-consistent" | "no-disagreement" | "budget-exhausted" | "evaluation-failed";
  coverage: "exhaustive" | "optimal" | "partial" | "not-needed";
  survivors: string[];
  selected: Selection | null;
  work: Work;
};

function hasShape(value: unknown, fields: string[]) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(name => Object.hasOwn(value, name));
}

function validateRequest(domain: ImprovementDomain, candidates: readonly Candidate[], known: readonly Known[],
  pool: readonly PoolRow[], maxExecutions: number) {
  if (!isImprovementDomain(domain) || !Number.isSafeInteger(maxExecutions) || maxExecutions < 1 || maxExecutions > 512) {
    throw new Error("Invalid query domain or execution budget (1–512).");
  }
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 16
      || !Array.isArray(known) || known.length > 100 || !Array.isArray(pool) || pool.length > 64) {
    throw new Error("A query accepts 1–16 candidates, up to 100 corrections and up to 64 pool inputs.");
  }
  const ids = new Set<string>();
  const artifacts = new Set<string>();
  for (const candidate of candidates) {
    if (!hasShape(candidate, ["id", "artifact"]) || typeof candidate.id !== "string" || !candidate.id.trim()
        || candidate.id.length > 256 || ids.has(candidate.id)) throw new Error("Invalid or repeated query candidate ID.");
    validateImprovementArtifact(domain, candidate.artifact);
    const hash = inputIdentity(candidate.artifact);
    if (artifacts.has(hash)) throw new Error("Duplicate query candidate artifact.");
    ids.add(candidate.id);
    artifacts.add(hash);
  }
  if (known.length) validateImprovementCases(known);
  for (const row of pool) {
    if (!hasShape(row, ["id", "input", "cost"]) || !Number.isSafeInteger(row.cost) || row.cost < 1 || row.cost > 1000) {
      throw new Error("Each unlabeled query input needs an ID, input, and an integer review cost from 1 to 1000.");
    }
  }
  if (pool.length) validateImprovementCases(pool.map(({ id, input }) => ({ id, input, expected: null })));
}

/** Select the strongest worst-case split per unit of review cost without reading pool labels. */
export async function selectReviewQuery(domain: ImprovementDomain, candidates: readonly Candidate[],
  known: readonly Known[], pool: readonly PoolRow[], maxExecutions: number): Promise<ReviewQueryResult> {
  validateRequest(domain, candidates, known, pool, maxExecutions);
  const work: Work = { knownExecutions: 0, poolExecutions: 0, failedExecutions: 0, completedPoolInputs: 0, failedPoolInputs: 0 };
  let survivors = [...candidates];
  let selected: Selection | null = null;
  function finish(status: ReviewQueryResult["status"], coverage: ReviewQueryResult["coverage"]): ReviewQueryResult {
    return { status, coverage, survivors: survivors.map(item => item.id), selected, work };
  }
  for (const correction of known) {
    if (survivors.length === 0) break;
    if (maxExecutions - work.knownExecutions < survivors.length) {
      // The previous panel is only provisionally consistent with the unexamined labels.
      survivors = [];
      return finish("budget-exhausted", "partial");
    }
    const matches: Candidate[] = [];
    const expected = JSON.parse(JSON.stringify(correction.expected));
    for (const candidate of survivors) {
      work.knownExecutions++;
      try {
        const value = await executeImprovement(domain, candidate.artifact, correction.input);
        if (isDeepStrictEqual(value, expected)) matches.push(candidate);
      } catch {
        work.failedExecutions++;
      }
    }
    survivors = matches;
  }
  if (survivors.length <= 1) return finish(survivors.length ? "one-consistent" : "none-consistent", "not-needed");

  // Stable sort preserves input order when costs are equal. All comparisons use integer products.
  const ordered = [...pool].sort((a, b) => a.cost - b.cost);
  for (const row of ordered) {
    if (selected && (survivors.length - 1) * selected.cost <= selected.guaranteedEliminations * row.cost) {
      return finish("review", work.failedPoolInputs ? "partial" : "optimal");
    }
    if (maxExecutions - work.knownExecutions - work.poolExecutions < survivors.length) {
      return finish(selected ? "review" : "budget-exhausted", "partial");
    }
    const groups = new Map<string, Group>();
    for (const candidate of survivors) {
      work.poolExecutions++;
      let value: unknown;
      try {
        value = await executeImprovement(domain, candidate.artifact, row.input);
      } catch {
        work.failedExecutions++;
        work.failedPoolInputs++;
        groups.clear();
        break;
      }
      const valueSha256 = inputIdentity(value);
      const group = groups.get(valueSha256);
      if (group) group.candidateIds.push(candidate.id);
      else groups.set(valueSha256, { valueSha256, candidateIds: [candidate.id] });
    }
    if (!groups.size) continue;
    work.completedPoolInputs++;
    if (groups.size === 1) continue;
    const values = [...groups.values()];
    const guaranteedEliminations = survivors.length - Math.max(...values.map(group => group.candidateIds.length));
    if (!selected || guaranteedEliminations * selected.cost > selected.guaranteedEliminations * row.cost) {
      selected = { id: row.id, cost: row.cost, guaranteedEliminations, groups: values };
    }
  }
  if (work.failedPoolInputs) return finish(selected ? "review" : "evaluation-failed", "partial");
  return finish(selected ? "review" : "no-disagreement", "exhaustive");
}
