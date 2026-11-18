import { withReasoningBudget, type ReasoningProblem } from "./reasoning-family.ts";

const policies = ["weighted-dpll", "short-clause-dpll", "occurrence-dpll"] as const;
const structuralPolicies = ["structural-dpll", "short-clause-dpll", "occurrence-dpll"] as const;
const maxVariables = 14;
const maxClauses = 128;
const maxClauseLiterals = 2 * maxVariables;

type Policy = typeof policies[number];
type Formula = readonly (readonly number[])[];
type Charge = (units?: number) => void;
type ClauseMask = { positive: number; negative: number };
type HornRule = { head: number; prerequisites: number[] };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parse(input: unknown) {
  if (!record(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input, "variables")
      || !Object.hasOwn(input, "clauses") || typeof input.variables !== "number"
      || !Number.isInteger(input.variables) || input.variables < 0 || input.variables > maxVariables
      || !Array.isArray(input.clauses) || input.clauses.length > maxClauses) {
    throw new Error("Invalid CNF variables or clause count.");
  }
  const variables = input.variables;
  const clauses = new Map<string, number[]>();
  const masks: ClauseMask[] = [];
  let preprocessingWork = 1;
  for (const rawClause of input.clauses) {
    if (!Array.isArray(rawClause) || rawClause.length > maxClauseLiterals) throw new Error("Invalid CNF clause.");
    preprocessingWork += 1 + rawClause.length;
    let positive = 0;
    let negative = 0;
    const unique = new Set<number>();
    for (const literal of rawClause) {
      if (!Number.isInteger(literal) || literal === 0 || Math.abs(literal) > variables) {
        throw new Error("Invalid CNF literal.");
      }
      const bit = 1 << (Math.abs(literal) - 1);
      if (literal > 0) positive |= bit;
      else negative |= bit;
      unique.add(literal);
    }
    masks.push({ positive, negative });
    if (positive & negative) continue;
    const clause = [...unique].sort((left, right) => left - right);
    clauses.set(JSON.stringify(clause), clause);
  }
  const canonical = [...clauses.keys()].sort().map((key) => clauses.get(key)!);
  return { variables, masks, clauses: canonical, preprocessingWork, key: JSON.stringify([variables, canonical]) };
}

function reduceFormula(clauses: Formula, values: Int8Array, charge: Charge): Formula | null {
  while (true) {
    const reduced: number[][] = [];
    let assigned = false;
    for (const clause of clauses) {
      charge();
      const remaining: number[] = [];
      let satisfied = false;
      for (const literal of clause) {
        charge();
        const value = values[Math.abs(literal) - 1];
        if (value === Math.sign(literal)) {
          satisfied = true;
          break;
        }
        if (value === 0) remaining.push(literal);
      }
      if (satisfied) continue;
      if (!remaining.length) return null;
      if (remaining.length === 1) {
        charge();
        const unit = remaining[0];
        values[Math.abs(unit) - 1] = Math.sign(unit);
        assigned = true;
      } else {
        reduced.push(remaining);
      }
    }
    if (!assigned) return reduced;
    clauses = reduced;
  }
}

function branchLiteral(clauses: Formula, variables: number, policy: Policy, charge: Charge) {
  let shortest = variables;
  if (policy === "short-clause-dpll") {
    for (const clause of clauses) {
      charge();
      shortest = Math.min(shortest, clause.length);
    }
  }
  const positive = new Uint32Array(variables);
  const negative = new Uint32Array(variables);
  for (const clause of clauses) {
    charge();
    if (policy === "short-clause-dpll" && clause.length !== shortest) continue;
    // Integer scaling of the two-sided Jeroslow-Wang weight.
    const weight = policy === "weighted-dpll" ? 1 << (variables - clause.length) : 1;
    for (const literal of clause) {
      charge();
      if (literal > 0) positive[literal - 1] += weight;
      else negative[-literal - 1] += weight;
    }
  }

  let best = 0;
  let bestWeight = 0;
  for (let index = 0; index < variables; index++) {
    charge();
    const weight = positive[index] + negative[index];
    if (weight > bestWeight) {
      best = index;
      bestWeight = weight;
    }
  }
  return positive[best] >= negative[best] ? best + 1 : -(best + 1);
}

function dpll(clauses: Formula, values: Int8Array, policy: Policy, charge: Charge): Int8Array | null {
  charge();
  const reduced = reduceFormula(clauses, values, charge);
  if (reduced === null) return null;
  if (!reduced.length) return values;

  const preferred = branchLiteral(reduced, values.length, policy, charge);
  for (const literal of [preferred, -preferred]) {
    charge(values.length + 1);
    const trial = values.slice();
    trial[Math.abs(literal) - 1] = Math.sign(literal);
    const solved = dpll(reduced, trial, policy, charge);
    if (solved !== null) return solved;
  }
  return null;
}

function recognizeHorn(clauses: Formula): { rules: HornRule[] | null; work: number } {
  let work = 0;
  const rules: HornRule[] = [];
  for (const clause of clauses) {
    work++;
    let head = -1;
    const prerequisites: number[] = [];
    for (const literal of clause) {
      work++;
      if (literal < 0) {
        prerequisites.push(-literal - 1);
      } else {
        if (head >= 0) return { rules: null, work };
        head = literal - 1;
      }
    }
    rules.push({ head, prerequisites });
  }
  return { rules, work };
}

function forwardChain(rules: HornRule[], values: Int8Array, charge: Charge): Int8Array | null {
  charge(values.length);
  const dependents = Array.from({ length: values.length }, (): number[] => []);
  const remaining = new Uint8Array(rules.length);
  const agenda: number[] = [];

  function infer(head: number) {
    charge();
    // A goal has no positive literal and is contradicted when its body is true.
    if (head < 0) return false;
    if (values[head] === 0) {
      values[head] = 1;
      agenda.push(head);
    }
    return true;
  }

  for (const [index, { head, prerequisites }] of rules.entries()) {
    charge();
    remaining[index] = prerequisites.length;
    if (prerequisites.length === 0 && !infer(head)) return null;
    for (const variable of prerequisites) {
      charge();
      dependents[variable].push(index);
    }
  }
  for (const variable of agenda) {
    charge();
    for (const rule of dependents[variable]) {
      charge();
      if (--remaining[rule] === 0 && !infer(rules[rule].head)) return null;
    }
  }
  return values;
}

function matches(masks: readonly ClauseMask[], assignment: number, all: number) {
  const unset = assignment ^ all;
  return masks.every(({ positive, negative }) => Boolean((assignment & positive) | (unset & negative)));
}

function independentSatisfiable(masks: readonly ClauseMask[], all: number) {
  for (let assignment = 0; assignment <= all; assignment++) {
    if (matches(masks, assignment, all)) return true;
  }
  return false;
}

export function prepareSat(input: unknown, version: 1 | 2 = 1): ReasoningProblem {
  const { variables, masks, clauses, preprocessingWork, key } = parse(input);
  const all = (1 << variables) - 1;
  const structure = version === 2 ? recognizeHorn(clauses) : undefined;
  const available: readonly string[] = version === 2 ? structuralPolicies : policies;
  let expected: boolean | undefined;

  return {
    key,
    policies: available,
    ...(structure ? { traits: structure.rules === null ? [] : ["horn"] } : {}),
    solve(policy, budget) {
      if (!available.includes(policy)) throw new Error("Unknown CNF search policy.");
      return withReasoningBudget(budget, (charge) => {
        charge(preprocessingWork + (structure?.work ?? 0));
        const values = new Int8Array(variables);
        const rules = policy === "structural-dpll" && structure?.rules;
        const solved = rules ? forwardChain(rules, values, charge)
          : dpll(clauses, values, policy === "structural-dpll" ? "weighted-dpll" : policy as Policy, charge);
        if (solved === null) return { satisfiable: false };
        charge(variables);
        return { satisfiable: true, assignment: Array.from(solved, (value) => value > 0) };
      });
    },
    verify(answer) {
      if (!record(answer) || !Object.hasOwn(answer, "satisfiable")) return false;
      if (answer.satisfiable === false && Object.keys(answer).length === 1) {
        expected ??= independentSatisfiable(masks, all);
        return !expected;
      }
      if (answer.satisfiable !== true || Object.keys(answer).length !== 2 || !Object.hasOwn(answer, "assignment")
          || !Array.isArray(answer.assignment) || answer.assignment.length !== variables) return false;
      let mask = 0;
      for (const [index, value] of answer.assignment.entries()) {
        if (typeof value !== "boolean") return false;
        if (value) mask |= 1 << index;
      }
      const valid = matches(masks, mask, all);
      if (valid) expected = true;
      return valid;
    },
  };
}
