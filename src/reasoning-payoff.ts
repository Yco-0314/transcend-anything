import { scoreReasoningCases, type ReasoningCase } from "./reasoning-family.ts";

type Budget = { workBudget: number; policyAttempts: number; adoptionHorizon: number };
type Evidence = {
  policy: string;
  probes: number;
  rejected: number;
  pairedCases: number;
  pairedIncumbentWork: number;
  pairedCandidateWork: number;
};
export type PayoffHistory = Map<string, Evidence[]>;

const cohortOf = ({ problem }: ReasoningCase) => problem.traits?.join("+") || "general";

function newEvidence(policies: readonly string[]): Evidence[] {
  return policies.map((policy) => ({ policy, probes: 0, rejected: 0, pairedCases: 0,
    pairedIncumbentWork: 0, pairedCandidateWork: 0 }));
}

function trial(cases: readonly ReasoningCase[], policy: string, cohort: string, workBudget: number) {
  const scored = scoreReasoningCases(cases, policy, workBudget);
  return { cohort, policy, work: scored.reduce((total, item) => total + item.work, 0),
    accepted: scored.every(({ verified }) => verified), cases: scored };
}

function affordable(evidence: Evidence, horizon: number, cases: number) {
  if (evidence.probes === 0) return true;
  if (evidence.rejected > 0 || evidence.pairedCases === 0) return false;
  return (evidence.pairedIncumbentWork - evidence.pairedCandidateWork) * horizon > evidence.pairedCandidateWork * cases;
}

function runLane(development: readonly ReasoningCase[], holdout: readonly ReasoningCase[], options: Budget,
  mode: "fixed" | "reset" | "inherited", history?: PayoffHistory,
) {
  const groups = Map.groupBy(development, cohortOf);
  const developmentTrials: ReturnType<typeof trial>[] = [];
  const decisions = [];
  const selectedByGroup = new Map<string, string | null>();
  const { workBudget, policyAttempts, adoptionHorizon } = options;
  for (const [cohort, examples] of groups) {
    const policies = examples[0].problem.policies;
    const evidence = history?.get(cohort) ?? newEvidence(policies.slice(1));
    const prior = structuredClone(evidence);
    const baseline = trial(examples, policies[0], cohort, workBudget);
    const candidates = mode === "fixed" ? [] : prior;
    const proposed = candidates.filter((entry) => !baseline.accepted || affordable(entry, adoptionHorizon, examples.length));
    const challenging = proposed.toSorted((left, right) => Number(left.probes > 0) - Number(right.probes > 0))
      .slice(0, policyAttempts - 1);
    const attempts = challenging.map(({ policy }) => trial(examples, policy, cohort, workBudget));
    const alternative = attempts.filter(({ accepted }) => accepted).sort((a, b) => a.work - b.work)[0];
    const explorationWork = attempts.reduce((total, item) => total + item.work, 0);
    const savedOnDevelopment = baseline.accepted && alternative ? Math.max(0, baseline.work - alternative.work) : 0;
    const breakEvenCases = savedOnDevelopment === 0 ? null
      : Math.floor(explorationWork * examples.length / savedOnDevelopment) + 1;
    const recover = !baseline.accepted && alternative !== undefined;
    const paysOff = breakEvenCases !== null && breakEvenCases <= adoptionHorizon;
    const selected = recover || paysOff ? alternative.policy : baseline.accepted ? baseline.policy : null;
    const rationale = selected === null ? "unverified" : recover ? "coverage-recovery" : paysOff ? "projected-payoff"
      : savedOnDevelopment > 0 ? "exploration-cost" : mode === "inherited" && candidates.length > 0 && !proposed.length
        ? "no-affordable-probe" : "incumbent";
    selectedByGroup.set(cohort, selected);
    decisions.push({ cohort, prior, selected, rationale, explorationWork, savingsOnDevelopment: savedOnDevelopment,
      breakEvenCases, skippedPolicies: candidates.filter(({ policy }) => !challenging.some((entry) => entry.policy === policy))
        .map(({ policy }) => policy) });
    developmentTrials.push(baseline, ...attempts);
    if (history) {
      for (const attempt of attempts) {
        const entry = evidence.find(({ policy }) => policy === attempt.policy)!;
        entry.probes++;
        if (!attempt.accepted) entry.rejected++;
        if (attempt.accepted && baseline.accepted) {
          entry.pairedCases += examples.length;
          entry.pairedIncumbentWork += baseline.work;
          entry.pairedCandidateWork += attempt.work;
        }
      }
      history.set(cohort, evidence);
    }
  }

  const scoredHoldout = holdout.flatMap((row) => {
    const cohort = cohortOf(row);
    const policy = selectedByGroup.has(cohort) ? selectedByGroup.get(cohort)! : row.problem.policies[0];
    if (policy === null) return [];
    return scoreReasoningCases([row], policy, workBudget).map((score) => ({ ...score, cohort, policy }));
  });
  return { decisions, development: developmentTrials, holdout: scoredHoldout };
}

export function runPayoffArms(development: readonly ReasoningCase[], holdout: readonly ReasoningCase[], options: Budget,
  history: PayoffHistory, frozenHistory?: PayoffHistory,
) {
  return { fixed: runLane(development, holdout, options, "fixed"), reset: runLane(development, holdout, options, "reset"),
    inherited: runLane(development, holdout, options, "inherited", history),
    ...(frozenHistory ? { frozen: runLane(development, holdout, options, "inherited", frozenHistory) } : {}) };
}
