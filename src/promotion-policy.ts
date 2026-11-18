import type { BenchmarkScore } from "./benchmark-score.ts";

export interface PromotionPair {
  id: string;
  raw: BenchmarkScore;
  projected: BenchmarkScore;
  rawInputBytes: number;
  projectedInputBytes: number;
}

export interface PromotionDecision {
  status: "ready" | "blocked";
  reasons: string[];
  taskCount: number;
  exactEvidenceGain: number;
  rawInputBytes: number;
  projectedInputBytes: number;
}

export interface IncumbentPair {
  id: string;
  incumbent: BenchmarkScore;
  candidate: BenchmarkScore;
  incumbentInputBytes: number;
  candidateInputBytes: number;
}

function exactAnswer(score: BenchmarkScore): boolean {
  return score.passed && score.reported === score.expected && score.correct === score.expected
    && score.verified === score.expected && score.unexpected === 0;
}

export function decidePromotion(pairs: readonly PromotionPair[]): PromotionDecision {
  const reasons: string[] = [];
  const taskIds = new Set<string>();
  let exactEvidenceGain = 0;
  let rawInputBytes = 0;
  let projectedInputBytes = 0;
  let measurableWin = false;

  if (pairs.length === 0) reasons.push("Promotion requires at least one task.");

  for (const pair of pairs) {
    const { id, raw, projected } = pair;
    if (taskIds.has(id)) reasons.push(`Duplicate promotion task ${id}.`);
    taskIds.add(id);

    if (raw.expected !== projected.expected) {
      reasons.push(`Task ${id} has different expected claim counts across arms.`);
    }
    if (!exactAnswer(projected)) {
      reasons.push(`Task ${id} requires an exact TA answer with every expected claim and zero extras.`);
    }
    if (projected.correct < raw.correct) reasons.push(`Task ${id} has fewer correct claims with TA.`);
    if (projected.verified < raw.verified) reasons.push(`Task ${id} has fewer verified claims with TA.`);
    if (pair.projectedInputBytes > pair.rawInputBytes) reasons.push(`Task ${id} uses more input bytes with TA.`);

    if (projected.verified > raw.verified || pair.projectedInputBytes < pair.rawInputBytes) measurableWin = true;
    exactEvidenceGain += projected.verified - raw.verified;
    rawInputBytes += pair.rawInputBytes;
    projectedInputBytes += pair.projectedInputBytes;
  }

  if (pairs.length > 0 && !measurableWin) {
    reasons.push("No measurable win in verified claims or input bytes.");
  }

  return {
    status: reasons.length === 0 ? "ready" : "blocked",
    reasons,
    taskCount: pairs.length,
    exactEvidenceGain,
    rawInputBytes,
    projectedInputBytes,
  };
}

export function decideIncumbentPromotion(pairs: readonly IncumbentPair[]) {
  const reasons: string[] = [];
  const byteGrowth: { id: string; additionalBytes: number; verifiedGain: number; unexpectedReduction: number }[] = [];
  let exactEvidenceGain = 0;
  let unexpectedReduction = 0;
  let incumbentInputBytes = 0;
  let candidateInputBytes = 0;
  let measurableWin = false;

  for (const pair of pairs) {
    const { id, incumbent, candidate } = pair;
    if (incumbent.expected !== candidate.expected || !exactAnswer(candidate)) {
      reasons.push(`Task ${id} requires an exact candidate projection against the same expected claims.`);
    }
    if (candidate.correct < incumbent.correct || candidate.verified < incumbent.verified
      || candidate.unexpected > incumbent.unexpected) {
      reasons.push(`Task ${id} regressed against the incumbent TA projection.`);
    }
    const verifiedGain = candidate.verified - incumbent.verified;
    const reducedExtras = incumbent.unexpected - candidate.unexpected;
    const additionalBytes = pair.candidateInputBytes - pair.incumbentInputBytes;
    const improvesClaims = verifiedGain > 0 || reducedExtras > 0;
    if (additionalBytes > 0) {
      if (improvesClaims) byteGrowth.push({ id, additionalBytes, verifiedGain, unexpectedReduction: reducedExtras });
      else reasons.push(`Task ${id} uses more input bytes than the incumbent without improving its claims.`);
    }
    if (improvesClaims || additionalBytes < 0) measurableWin = true;
    exactEvidenceGain += verifiedGain;
    unexpectedReduction += reducedExtras;
    incumbentInputBytes += pair.incumbentInputBytes;
    candidateInputBytes += pair.candidateInputBytes;
  }
  if (!measurableWin) reasons.push("No measurable win in projected claims or input bytes against the incumbent TA.");

  return {
    status: reasons.length === 0 ? "ready" as const : "blocked" as const,
    reasons, taskCount: pairs.length, exactEvidenceGain, unexpectedReduction,
    incumbentInputBytes, candidateInputBytes, byteGrowth,
  };
}
