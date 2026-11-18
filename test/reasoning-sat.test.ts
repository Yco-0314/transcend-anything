import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareSat } from "../src/reasoning-sat.ts";

test("the fixed DPLL policy returns a checkable certificate and obeys its work budget", () => {
  const problem = prepareSat({ variables: 3, clauses: [[1], [-1, 2], [-2, 3]] });
  const result = problem.solve(problem.policies[0], 10_000);
  assert.equal(result.status, "solved");
  if (result.status !== "solved") return;
  assert.deepEqual(result.answer, { satisfiable: true, assignment: [true, true, true] });
  assert.ok(problem.verify(result.answer));
  assert.equal(problem.verify({ satisfiable: true, assignment: [true, false, true] }), false);
  assert.equal(problem.verify({ satisfiable: false }), false);
  assert.deepEqual(problem.solve(problem.policies[0], result.work), result);
  assert.deepEqual(problem.solve(problem.policies[0], result.work - 1), {
    status: "exhausted", work: result.work - 1,
  });
  assert.deepEqual(problem.solve(problem.policies[0], 1), { status: "exhausted", work: 1 });
});

test("the independent CNF oracle rejects a false certificate and confirms UNSAT across policies", () => {
  const clauses = [[1, 2], [-1, -2], [2, 3], [-2, -3], [1, 3], [-1, -3]];
  const problem = prepareSat({ variables: 3, clauses });
  assert.ok(problem.policies.length >= 3);
  assert.equal(problem.verify({ satisfiable: false }), true);
  assert.equal(problem.verify({ satisfiable: false, assignment: [] }), false);
  assert.equal(problem.verify({ satisfiable: true, assignment: [false, true, false] }), false);
  for (const policy of problem.policies) {
    const result = problem.solve(policy, 10_000);
    assert.equal(result.status, "solved");
    if (result.status === "solved") assert.deepEqual(result.answer, { satisfiable: false });
  }
  assert.throws(() => problem.solve("unknown", 10_000), /policy/u);
});

test("canonical CNF inputs identify permutations, including repeated literals and clauses", () => {
  const canonical = prepareSat({ variables: 3, clauses: [[1, -2], [3]] });
  const permuted = prepareSat({ variables: 3, clauses: [[3], [-2, 1, 1], [-2, 1], [3, -3]] });
  assert.equal(permuted.key, canonical.key);
  assert.notEqual(prepareSat({ variables: 3, clauses: [[1, 2], [3]] }).key, canonical.key);
  assert.ok(permuted.verify({ satisfiable: true, assignment: [false, false, true] }));
  assert.equal(permuted.verify({ satisfiable: true, assignment: [false, false, 1] }), false);
  assert.equal(permuted.verify({ satisfiable: true, assignment: [false, , true] }), false);
});

test("empty CNFs and empty clauses allow zero variables within fixed input limits", () => {
  const satisfiable = prepareSat({ variables: 0, clauses: [] });
  const unsatisfiable = prepareSat({ variables: 0, clauses: [[]] });
  assert.ok(satisfiable.verify({ satisfiable: true, assignment: [] }));
  assert.ok(unsatisfiable.verify({ satisfiable: false }));
  assert.equal(prepareSat({ variables: 1, clauses: [[1, 1, 1]] }).key,
    prepareSat({ variables: 1, clauses: [[1]] }).key);
  assert.throws(() => prepareSat({ variables: 15, clauses: [] }), /variables/u);
  assert.throws(() => prepareSat({ variables: 1, clauses: Array.from({ length: 129 }, () => []) }), /clause count/u);
  assert.throws(() => prepareSat({ variables: 1, clauses: [Array.from({ length: 29 }, () => 1)] }), /clause/u);
  for (const literal of [0, 2, -2, 1.5, null]) {
    assert.throws(() => prepareSat({ variables: 1, clauses: [[literal]] }), /literal/u);
  }
});

test("v2 structural DPLL forward chains Horn facts and negative goals within its work budget", () => {
  const clauses = [[1], [-1, 2], [-2, 3], [-1, -3, -3, 4], [1, 2, -1], [1]];
  const problem = prepareSat({ variables: 6, clauses: [...clauses, [-4, -5]] }, 2);
  assert.deepEqual(problem.policies, ["structural-dpll", "short-clause-dpll", "occurrence-dpll"]);
  assert.deepEqual(problem.traits, ["horn"]);
  const result = problem.solve("structural-dpll", 10_000);
  assert.equal(result.status, "solved");
  if (result.status !== "solved") return;
  assert.deepEqual(result.answer, { satisfiable: true, assignment: [true, true, true, true, false, false] });
  assert.ok(problem.verify(result.answer));
  assert.deepEqual(problem.solve("structural-dpll", result.work), result);
  assert.deepEqual(problem.solve("structural-dpll", result.work - 1), { status: "exhausted", work: result.work - 1 });

  const contradiction = prepareSat({ variables: 6, clauses: [...clauses, [-4]] }, 2);
  const decision = contradiction.solve("structural-dpll", 10_000);
  assert.equal(decision.status, "solved");
  if (decision.status !== "solved") return;
  assert.deepEqual(decision.answer, { satisfiable: false });
  assert.ok(contradiction.verify(decision.answer));
  for (const [input, expected] of [
    [{ variables: 0, clauses: [] }, { satisfiable: true, assignment: [] }],
    [{ variables: 0, clauses: [[]] }, { satisfiable: false }],
    [{ variables: 2, clauses: [[-1, -2]] }, { satisfiable: true, assignment: [false, false] }],
  ] as const) {
    const constant = prepareSat(input, 2);
    assert.deepEqual(constant.traits, ["horn"]);
    const result = constant.solve("structural-dpll", 10_000);
    assert.equal(result.status, "solved");
    if (result.status === "solved") assert.deepEqual(result.answer, expected);
  }
});

test("every v2 non-Horn policy charges the same recognition work before regular DPLL", () => {
  const input = { variables: 2, clauses: [[1, 2]] };
  const v1 = prepareSat(input);
  const v2 = prepareSat(input, 2);
  assert.deepEqual(v1.policies, ["weighted-dpll", "short-clause-dpll", "occurrence-dpll"]);
  assert.equal(Object.hasOwn(v1, "traits"), false);
  assert.deepEqual(v2.traits, []);
  assert.equal(v1.key, v2.key);
  const weighted = v1.solve("weighted-dpll", 10_000);
  const structural = v2.solve("structural-dpll", 10_000);
  assert.equal(weighted.status, "solved");
  assert.equal(structural.status, "solved");
  if (weighted.status !== "solved" || structural.status !== "solved") return;
  assert.deepEqual(structural.answer, weighted.answer);
  assert.equal(structural.work, weighted.work + 3);
  assert.deepEqual(v2.solve("structural-dpll", weighted.work), { status: "exhausted", work: weighted.work });
  for (const policy of v2.policies.slice(1)) {
    const old = v1.solve(policy, 10_000);
    assert.deepEqual(v2.solve(policy, 10_000), { ...old, work: old.work + 3 });
  }
});
