import { fields, list, token } from "./method-input.ts";

type Bound = { lower: number; upper: number };
type Cost = { total: number | null; knownSubtotal: number };
type Comparison = { pooled: { net: Bound }; byRound: { tasks: number; net: Bound }[];
  byStratum?: { stratum: string | null; tasks: number; net: Bound }[] };
type Study = {
  arms: { id: string; role: string }[];
  units: string[];
  inherited: string;
  tasks: { id: string; passed: Record<string, boolean | null> }[];
  rounds: { tasks: unknown[] }[];
  comparisons: Record<string, Comparison>;
  costs: Record<string, Record<string, Cost>>;
};
type Status = "met" | "unmet" | "insufficient";
type Check = { metric: string; status: Status; lower: number | null; upper: number | null; minimum?: number; maximum?: number;
  control?: string; unit?: string; stratum?: string; failedTaskIds?: string[]; unknownTaskIds?: string[] };

function integer(value: unknown, minimum: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw new Error("Invalid adoption policy threshold.");
  return value;
}

function costLimits(value: unknown, units: string[], relative: boolean): Record<string, number | null> {
  const limits = fields(value, units);
  return Object.fromEntries(units.map(unit => [unit, limits[unit] === null ? null
    : integer(limits[unit], relative ? Number.MIN_SAFE_INTEGER : 0)]));
}

function minimumCheck(metric: string, lower: number, upper: number, minimum: number): Check {
  const status = lower >= minimum ? "met" : upper < minimum ? "unmet" : "insufficient";
  return { metric, lower, upper, minimum, status };
}

// A required cost stays unverified until all of its contributions have been measured.
// Its measured subtotal can still prove that an absolute or relative cap was exceeded.
function maximumCheck(metric: string, lower: number | null, upper: number | null, maximum: number, complete: boolean): Check {
  const status = lower !== null && lower > maximum ? "unmet" : complete && upper !== null && upper <= maximum ? "met" : "insufficient";
  return { metric, lower, upper, maximum, status };
}

export function decideMethodAdoption(value: unknown, policySha256: string, study: Study) {
  const { arms, units, inherited, tasks, rounds, comparisons, costs } = study;
  const policy = fields(value, ["schemaVersion", "minPassed", "minNonemptyRounds", "protectedTasks", "protectedStrata", "maxTotalCost", "controls"]);
  if (policy.schemaVersion !== 1) throw new Error("Unsupported adoption policy version.");
  const controls = arms.filter(arm => arm.id !== inherited);
  const rules = fields(policy.controls, controls.map(arm => arm.id));
  const absolute = costLimits(policy.maxTotalCost, units, false);
  const protectedTasks = list(policy.protectedTasks, 0, 20_000).map(token);
  const protectedStrata = list(policy.protectedStrata, 0, 256).map(entry => {
    const group = fields(entry, ["id", "minTasks"]);
    return { id: token(group.id), minTasks: integer(group.minTasks, 1) };
  });
  if (new Set(protectedTasks).size !== protectedTasks.length || new Set(protectedStrata.map(group => group.id)).size !== protectedStrata.length) {
    throw new Error("Duplicate protected task or stratum in adoption policy.");
  }
  const byId = new Map(tasks.map(task => [task.id, task]));
  const knownPasses = tasks.filter(task => task.passed[inherited] === true).length;
  const unknown = tasks.filter(task => task.passed[inherited] === null).length;
  const checks = [minimumCheck("passed-tasks", knownPasses, knownPasses + unknown, integer(policy.minPassed, 1))];
  const nonempty = rounds.filter(round => round.tasks.length).length;
  const minRounds = integer(policy.minNonemptyRounds, 2);
  checks.push({ metric: "nonempty-rounds", lower: nonempty, upper: nonempty, minimum: minRounds, status: nonempty >= minRounds ? "met" : "insufficient" });
  const failedTaskIds: string[] = [], unknownTaskIds: string[] = [];
  for (const id of protectedTasks) {
    const task = byId.get(id);
    if (!task) throw new Error("Unregistered protected task: " + id);
    if (task.passed[inherited] === false) failedTaskIds.push(id);
    if (task.passed[inherited] === null) unknownTaskIds.push(id);
  }
  if (protectedTasks.length) {
    const upper = protectedTasks.length - failedTaskIds.length;
    checks.push({ ...minimumCheck("protected-task-passes", upper - unknownTaskIds.length, upper, protectedTasks.length), failedTaskIds, unknownTaskIds });
  }
  for (const unit of units) {
    const cost = costs[inherited][unit];
    if (absolute[unit] !== null) checks.push({ ...maximumCheck("total-cost", cost.knownSubtotal, cost.total, absolute[unit], cost.total !== null), unit });
  }
  for (const { id, role } of controls) {
    const rule = fields(rules[id], ["minNetGain", "minWinningRounds", "maxExtraCost"]);
    const minNet = integer(rule.minNetGain, 0);
    const extra = costLimits(rule.maxExtraCost, units, true);
    if ((role === "reset" || role === "frozen") && minNet === 0 && !Object.values(extra).some(limit => limit !== null && limit < 0)) {
      throw new Error("Register a positive net gain or a strict cost saving against " + role + ".");
    }
    if (units.every(unit => absolute[unit] === null && extra[unit] === null)) throw new Error("Register a cost constraint for each comparison.");
    const { pooled, byRound, byStratum } = comparisons[id];
    checks.push({ ...minimumCheck("net-gain", pooled.net.lower, pooled.net.upper, minNet), control: id });
    const wins = byRound.filter(round => round.net.lower > 0).length;
    const possibleWins = byRound.filter(round => round.net.upper > 0).length;
    checks.push({ ...minimumCheck("winning-rounds", wins, possibleWins, integer(rule.minWinningRounds, 0)), control: id });
    for (const unit of units) {
      const maximum = extra[unit];
      if (maximum === null) continue;
      const candidate = costs[inherited][unit], baseline = costs[id][unit];
      const lower = baseline.total === null ? null : candidate.knownSubtotal - baseline.total;
      const upper = candidate.total === null ? null : candidate.total - baseline.knownSubtotal;
      checks.push({ ...maximumCheck("extra-cost", lower, upper, maximum, candidate.total !== null && baseline.total !== null), unit, control: id });
    }
    for (const group of protectedStrata) {
      const observed = byStratum?.find(row => row.stratum === group.id);
      const count = observed?.tasks ?? 0;
      checks.push({ metric: "stratum-coverage", lower: byStratum ? count : null, upper: byStratum ? count : null,
        minimum: group.minTasks, status: count >= group.minTasks ? "met" : "insufficient", stratum: group.id, control: id });
      if (observed) checks.push({ ...minimumCheck("stratum-net-gain", observed.net.lower, observed.net.upper, 0), stratum: group.id, control: id });
    }
  }
  const status = checks.some(check => check.status === "unmet") ? "unmet" : checks.some(check => check.status === "insufficient") ? "insufficient" : "met";
  return { policySha256, scope: "registered-cohort", status, checks };
}
