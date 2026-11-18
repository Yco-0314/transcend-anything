import { isDeepStrictEqual } from "node:util";

type Checks = readonly { id: string; passed: boolean; protected: boolean }[];
type Observation = { candidateSha256: string | null; checks?: Checks };
type Round = { trials: readonly Observation[]; evaluation: Observation | null };

function consistentSuite(observations: readonly Observation[]) {
  const byCandidate = new Map<string, Checks | undefined>();
  for (const { candidateSha256, checks } of observations) {
    if (candidateSha256 === null) continue;
    if (byCandidate.has(candidateSha256) && !isDeepStrictEqual(byCandidate.get(candidateSha256), checks)) return false;
    byCandidate.set(candidateSha256, checks);
  }
  return true;
}

export function sameEvaluationResults(left: Round, right: Round) {
  return consistentSuite([...left.trials, ...right.trials])
    && consistentSuite([left.evaluation, right.evaluation].filter((result) => result !== null));
}
