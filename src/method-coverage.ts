type Task = { id: string; passed: Record<string, boolean | null>; sameOutputGroup?: Record<string, number> };
type Round = { id: string; tasks: readonly Task[] };

function summary(reachable: number, commonFailures: number, unresolved: number) {
  return { tasks: reachable + commonFailures + unresolved, reachable, commonFailures, unresolved,
    oraclePasses: { lower: reachable, upper: reachable + unresolved } };
}

export function summarizeMethodCoverage(arms: readonly { id: string }[], rounds: readonly Round[]) {
  const commonFailureIds: string[] = [];
  const unresolvedIds: string[] = [];
  const switchGain = Object.fromEntries(arms.map(({ id }) => [id, { lower: 0, upper: 0 }]));
  let totalReachable = 0;
  const byRound = rounds.map(round => {
    let reachable = 0, commonFailures = 0, unresolved = 0;
    for (const task of round.tasks) {
      const knownWinner = arms.some(({ id }) => task.passed[id] === true);
      // A common unknown reference can make identical returned outputs pass only together.
      // Reviewed verdicts and unavailable executions have independent group IDs.
      const group = (id: string) => task.sameOutputGroup?.[id] ?? id;
      const unknownGroups = new Set(arms.filter(({ id }) => task.passed[id] === null).map(({ id }) => group(id)));
      if (knownWinner) reachable++;
      else if (unknownGroups.size) {
        unresolved++;
        unresolvedIds.push(task.id);
      } else {
        commonFailures++;
        commonFailureIds.push(task.id);
      }
      for (const { id } of arms) {
        if (task.passed[id] === true) continue;
        if (task.passed[id] === false && knownWinner) switchGain[id].lower++;
        const distinctUnknown = unknownGroups.size > Number(unknownGroups.has(group(id)));
        if (knownWinner || distinctUnknown) switchGain[id].upper++;
      }
    }
    totalReachable += reachable;
    return { id: round.id, ...summary(reachable, commonFailures, unresolved) };
  });
  return { pooled: summary(totalReachable, commonFailureIds.length, unresolvedIds.length), byRound,
    commonFailureIds, unresolvedIds, switchGain };
}
