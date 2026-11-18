import { createHash } from "node:crypto";

import { readBounded } from "./local-archive.ts";
import { parseMethodReferences, scoreMethodOutputs } from "./method-exact.ts";
import { decodeUniqueJson } from "./workflow-notice-json.ts";

import { fields, list, token, type Fields } from "./method-input.ts";
import { decideMethodAdoption } from "./method-adoption.ts";
type Verdict = boolean | null;
type Costs = Record<string, Record<string, number | null>>;
type Task = { id: string; passed: Record<string, Verdict>; stratum: string | null; sameOutputGroup?: Record<string, number> };
type Arm = { id: string; role: "inherited" | "reset" | "frozen" | "reference" };
const digestPattern = /^[a-f0-9]{64}$/u;

function unique(seen: Set<string>, id: string, label: string) {
  if (seen.has(id)) throw new Error("Duplicate method comparison " + label + ": " + id);
  seen.add(id);
}

function parseArms(value: unknown): Arm[] {
  const seen = new Set<string>();
  const arms = list(value, 4, 16).map(entry => {
    const { id, role } = fields(entry, ["id", "role"]);
    if (role !== "inherited" && role !== "reset" && role !== "frozen" && role !== "reference") throw new Error("Unknown method role.");
    unique(seen, token(id), "arm");
    return { id: String(id), role } as Arm;
  });
  for (const role of ["inherited", "reset", "frozen"]) {
    if (arms.filter(arm => arm.role === role).length !== 1) throw new Error("Require one method with role " + role + ".");
  }
  return arms;
}

function costTable(value: unknown, ids: string[], units: string[]): Costs {
  const table = fields(value, ids);
  return Object.fromEntries(ids.map(id => {
    const row = fields(table[id], units);
    return [id, Object.fromEntries(units.map(unit => {
      const n = row[unit];
      if (n !== null && (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)) {
        throw new Error("Cost must be a nonnegative safe integer or null.");
      }
      return [unit, n === null ? null : Number(n)];
    }))];
  }));
}

function costsAcrossRounds(setup: number | null, roundValues: (number | null)[]) {
  let knownRounds = 0;
  let missingRounds = 0;
  for (const cost of roundValues) {
    if (cost === null) missingRounds++;
    else knownRounds += cost;
  }
  const knownSubtotal = knownRounds + (setup ?? 0);
  if (!Number.isSafeInteger(knownSubtotal)) throw new Error("Cost total exceeds the supported integer range.");
  const missingEntries = missingRounds + Number(setup === null);
  return { setup, rounds: missingRounds ? null : knownRounds, total: missingEntries ? null : knownSubtotal, knownSubtotal, missingEntries };
}

function byId(values: unknown[], keys: string[]) {
  const map = new Map<string, Fields>();
  for (const value of values) {
    const item = fields(value, keys);
    const id = token(item.id);
    if (map.has(id)) throw new Error("Duplicate observation ID: " + id);
    map.set(id, item);
  }
  return map;
}

function readStudy(protocol: Fields, observations: Fields, references?: ReturnType<typeof parseMethodReferences>) {
  const arms = parseArms(protocol.arms);
  const ids = arms.map(arm => arm.id);
  const units = list(protocol.costUnits, 1, 32).map(token);
  if (new Set(units).size !== units.length) throw new Error("Duplicate cost unit.");
  const setupCosts = costTable(observations.setupCosts, ids, units);
  const registered = list(protocol.rounds, 2, 256);
  const observed = byId(list(observations.rounds, registered.length, registered.length), ["id", "costs", "outcomes"]);
  const roundIds = new Set<string>(), taskIds = new Set<string>(), cohorts = new Set<string>();
  const strata = new Set<string>();
  let labelled = 0;
  const rounds = registered.map(entry => {
    const plan = fields(entry, ["id", "tasks"]);
    const id = token(plan.id);
    unique(roundIds, id, "round");
    const round = observed.get(id);
    if (!round) throw new Error("Missing registered round: " + id);
    const declared = list(plan.tasks, 0, 20_000);
    if (declared.length + taskIds.size > 20_000) throw new Error("Method comparison exceeds 20,000 tasks.");
    const outcomes = byId(list(round.outcomes, declared.length, declared.length), ["id", references ? "results" : "passed"]);
    const tasks: Task[] = declared.map(entry => {
      const row = fields(entry, ["id", "cohortSha256"], ["stratum"]);
      const taskId = token(row.id);
      unique(taskIds, taskId, "task");
      if (typeof row.cohortSha256 !== "string" || !digestPattern.test(row.cohortSha256)) throw new Error("Invalid cohort SHA-256.");
      unique(cohorts, row.cohortSha256, "cohort");
      const sample = outcomes.get(taskId);
      if (!sample) throw new Error("Missing registered outcome: " + taskId);
      if (row.stratum !== undefined && references?.strata.size) throw new Error("Choose a single source for the comparison strata.");
      const stratum = row.stratum === undefined ? references?.strata.get(taskId) ?? null : token(row.stratum);
      if (stratum !== null) {
        labelled++;
        strata.add(stratum);
        if (strata.size > 256) throw new Error("Method comparison exceeds 256 strata.");
      }
      if (references) return { id: taskId, stratum, ...scoreMethodOutputs(sample.results, ids, references.labels, taskId) };
      const passed = fields(sample.passed, ids);
      for (const value of Object.values(passed)) {
        if (value !== null && typeof value !== "boolean") throw new Error("Outcome must be true, false or null.");
      }
      return { id: taskId, passed: passed as Record<string, Verdict>, stratum };
    });
    return { id, tasks, costs: costTable(round.costs, ids, units) };
  });
  if (!taskIds.size || (labelled > 0 && labelled !== taskIds.size)) throw new Error("Require tasks and consistent stratum registration.");
  if (references) for (const id of references.labels.keys()) {
    if (!taskIds.has(id)) throw new Error("Reference has an unregistered task ID: " + id);
  }
  return { arms, units, setupCosts, rounds };
}

type Witnesses = { fixed: string[]; regressed: string[]; unresolved: string[]; uncertainNet: string[] };

function paired(tasks: Task[], inherited: string, control: string, witnesses?: Witnesses) {
  let fixed = 0, regressed = 0, bothPassed = 0, bothFailed = 0, unresolved = 0, lower = 0, upper = 0;
  for (const { id, passed, sameOutputGroup } of tasks) {
    const a = passed[inherited], b = passed[control];
    const matchedUnknown = a === null && b === null && sameOutputGroup && sameOutputGroup[inherited] === sameOutputGroup[control];
    if (!matchedUnknown) {
      const lo = Number(a ?? false) - Number(b ?? true);
      const hi = Number(a ?? true) - Number(b ?? false);
      lower += lo;
      upper += hi;
      if (lo !== hi) witnesses?.uncertainNet.push(id);
    }
    if (a === null || b === null) {
      unresolved++;
      witnesses?.unresolved.push(id);
    }
    else if (a && b) bothPassed++;
    else if (a) { fixed++; witnesses?.fixed.push(id); }
    else if (b) { regressed++; witnesses?.regressed.push(id); }
    else bothFailed++;
  }
  const direction = lower > 0 ? "ahead" : upper < 0 ? "behind" : tasks.length && lower === upper ? "tie" : "undetermined";
  return { tasks: tasks.length, fixed, regressed, bothPassed, bothFailed, unresolved, net: { lower, upper, direction } };
}

async function checkedFile(path: string, expected: string, label: string) {
  if (!digestPattern.test(expected)) throw new Error("Invalid " + label + " SHA-256.");
  const bytes = await readBounded(path, 16 * 1024 * 1024);
  if (createHash("sha256").update(bytes).digest("hex") !== expected) throw new Error(label + " digest mismatch.");
  return decodeUniqueJson(bytes, label);
}

export async function compareMethods(protocolPath: string, protocolSha256: string, observationsPath: string, observationsSha256: string,
  options: { referenceFile?: { path: string; sha256: string }; policyPath?: string; coverage?: boolean } = {}) {
  const { referenceFile, policyPath } = options;
  const protocol = fields(await checkedFile(protocolPath, protocolSha256, "protocol"),
    ["schemaVersion", "arms", "costUnits", "rounds"], ["policySha256"]);
  let policy: unknown;
  if (protocol.schemaVersion === 2) {
    if (typeof protocol.policySha256 !== "string" || !policyPath) throw new Error("Version 2 requires the registered adoption policy.");
    policy = await checkedFile(policyPath, protocol.policySha256, "policy");
  } else if (protocol.schemaVersion !== 1 || policyPath !== undefined || Object.hasOwn(protocol, "policySha256")) {
    throw new Error("Use a version 2 protocol to register an adoption policy.");
  }
  const observations = fields(await checkedFile(observationsPath, observationsSha256, "observations"),
    ["schemaVersion", "protocolSha256", "setupCosts", "rounds"]);
  if (observations.schemaVersion !== 1 || observations.protocolSha256 !== protocolSha256) {
    throw new Error("Method comparison requires version 1 observations bound to this protocol.");
  }
  const references = referenceFile ? parseMethodReferences(await checkedFile(referenceFile.path, referenceFile.sha256, "references"),
    protocolSha256, observationsSha256) : undefined;
  const { arms, units, rounds, setupCosts } = readStudy(protocol, observations, references);
  const inherited = arms.find(arm => arm.role === "inherited")!.id;
  const tasks = rounds.flatMap(round => round.tasks);
  const strata = Map.groupBy(tasks, task => task.stratum);
  const comparisons = Object.fromEntries(arms.filter(arm => arm.id !== inherited).map(({ id, role }) => {
    const byRound = rounds.map(round => ({ id: round.id, ...paired(round.tasks, inherited, id) }));
    const witnesses: Witnesses = { fixed: [], regressed: [], unresolved: [], uncertainNet: [] };
    const pooled = paired(tasks, inherited, id, witnesses);
    const groups = strata.has(null) ? [] : Array.from(strata, ([stratum, rows]) => ({ stratum, ...paired(rows, inherited, id) }));
    const macro = (bound: "lower" | "upper") => groups.reduce((sum, group) => sum + group.net[bound] / group.tasks, 0) / groups.length;
    return [id, { role, pooled, byRound, witnesses,
      ...(groups.length > 0 && { byStratum: groups, equalStratumNetRate: { lower: macro("lower"), upper: macro("upper") } }) }];
  }));
  const costs = Object.fromEntries(arms.map(({ id }) => [id, Object.fromEntries(units.map(unit =>
    [unit, costsAcrossRounds(setupCosts[id][unit], rounds.map(round => round.costs[id][unit]))]))]));
  const decision = protocol.schemaVersion === 2
    ? decideMethodAdoption(policy, String(protocol.policySha256), { arms, units, inherited, tasks, rounds, comparisons, costs })
    : undefined;
  const coverage = options.coverage ? (await import("./method-coverage.ts")).summarizeMethodCoverage(arms, rounds) : undefined;
  return { schemaVersion: protocol.schemaVersion, protocolSha256, observationsSha256,
    basis: references ? "exact-output" : "reviewed-verdicts",
    ...(referenceFile && { referencesSha256: referenceFile.sha256, labelledTasks: references!.labels.size }),
    stratumSource: strata.has(null) ? null : references?.strata.size ? "references" : "protocol",
    inherited, comparisons, costs, ...(decision && { decision }), ...(coverage && { coverage }) };
}
