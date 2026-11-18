import assert from "node:assert/strict";
import { test } from "node:test";
import { preparePath } from "../src/reasoning-path.ts";

const weighted = {
  vertices: 7, source: 0, target: 6, edges: [
    [0, 1, 20], [0, 2, 2], [2, 1, 1], [2, 3, 1], [1, 6, 2], [3, 6, 3],
    [1, 4, 0], [4, 1, 0], [4, 5, 1], [5, 6, 2],
  ],
};

test("each weighted path policy finds the cheaper directed route in a graph with a zero-weight cycle", () => {
  const problem = preparePath(weighted);
  assert.equal(problem.policies[0], "heap-dijkstra");
  assert.ok(new Set(problem.policies).size >= 3);
  for (const policy of problem.policies) {
    const result = problem.solve(policy, 10_000);
    assert.equal(result.status, "solved");
    assert.deepEqual(result.answer, { distance: 5, route: [0, 2, 1, 6] });
    assert.equal(problem.verify(result.answer), true);
  }
});

test("weighted path checks distances and complete witnesses independently of the chosen policy", () => {
  const graph = {
    vertices: 4, source: 0, target: 3, edges: [[0, 1, 1], [0, 2, 1], [1, 3, 2], [2, 3, 2], [0, 3, 9]],
  };
  const problem = preparePath(graph);
  const fixed = problem.solve(problem.policies[0], 10_000);
  const reverseTie = problem.solve("heap-dijkstra-high-tie", 10_000);
  assert.equal(fixed.status, "solved");
  assert.equal(reverseTie.status, "solved");
  assert.deepEqual(fixed.answer, { distance: 3, route: [0, 1, 3] });
  assert.deepEqual(reverseTie.answer, { distance: 3, route: [0, 2, 3] });
  for (const answer of [fixed.answer, reverseTie.answer]) assert.equal(problem.verify(answer), true);
  for (const candidate of [
    { distance: null }, { distance: 9, route: [0, 3] }, { distance: 3, route: [0, 3] },
    { distance: 3, route: [0, 1, 2, 3] }, { distance: 3, route: [0, 4, 3] },
    { distance: 3, route: [1, 3] }, { distance: 3, route: [0, 2] }, { distance: 3 }, null,
  ]) {
    assert.equal(problem.verify(candidate), false);
  }
});

test("weighted path distinguishes unreachable and already-at-target tasks", () => {
  const graph = { vertices: 4, source: 2, target: 0, edges: [[0, 1, 1], [1, 2, 0], [2, 3, 0]] };
  const unreachable = preparePath(graph);
  const singleton = preparePath({ ...graph, target: graph.source });
  for (const [problem, answer] of [[unreachable, { distance: null }], [singleton, { distance: 0, route: [2] }]] as const) {
    for (const policy of problem.policies) {
      const result = problem.solve(policy, 10_000);
      assert.equal(result.status, "solved");
      assert.deepEqual(result.answer, answer);
      assert.equal(problem.verify(answer), true);
    }
  }
  assert.equal(unreachable.verify({ distance: 0, route: [2, 0] }), false);
  assert.equal(singleton.verify({ distance: null }), false);
  for (const policy of singleton.policies) {
    assert.deepEqual(singleton.solve(policy, 1), { status: "solved", answer: { distance: 0, route: [2] }, work: 1 });
  }
});

test("weighted path canonicalizes edge order and dominated parallel edges", () => {
  const baseline = preparePath(weighted);
  const aliases = preparePath({ ...weighted, edges: [...weighted.edges].reverse().concat([
    [0, 2, 2], [0, 2, 80], [6, 6, 0], [1, 6, 19],
  ]) });
  assert.equal(aliases.key, baseline.key);
  for (const policy of baseline.policies) assert.deepEqual(aliases.solve(policy, 10_000), baseline.solve(policy, 10_000));
  assert.notEqual(preparePath({ ...weighted, edges: weighted.edges.concat([[0, 6, 1]]) }).key, baseline.key);
  const parallel = preparePath({ vertices: 2, source: 0, target: 1, edges: [[0, 1, 5], [0, 1, 2]] });
  assert.equal(parallel.verify({ distance: 2, route: [0, 1] }), true);
  assert.equal(parallel.verify({ distance: 5, route: [0, 1] }), false);
});

test("weighted path charges index setup, frontier work and witness recovery within the budget", () => {
  const problem = preparePath(weighted);
  for (const policy of problem.policies) {
    const trial = problem.solve(policy, 10_000);
    assert.equal(trial.status, "solved");
    assert.ok(trial.work > weighted.edges.length + weighted.vertices);
    assert.deepEqual(problem.solve(policy, trial.work), trial);
    for (const budget of [1, trial.work - 1]) {
      const exhausted = problem.solve(policy, budget);
      assert.equal(exhausted.status, "exhausted");
      assert.ok(exhausted.work <= budget);
      assert.equal(Object.hasOwn(exhausted, "answer"), false);
    }
  }
  assert.throws(() => problem.solve("not-a-policy", 10_000), /policy/iu);
});

test("weighted path rejects malformed or excessive graphs and keeps arithmetic exact", () => {
  for (const invalid of [
    null, { ...weighted, vertices: 0 }, { ...weighted, vertices: 65 }, { ...weighted, source: -1 },
    { ...weighted, target: 7 }, { ...weighted, extra: true }, { ...weighted, edges: [[0, 7, 1]] },
    { ...weighted, edges: [[1, 2, -1]] }, { ...weighted, edges: [[1, 2, 0.25]] },
    { ...weighted, edges: [[1, 2, Number.MAX_SAFE_INTEGER]] },
    { ...weighted, edges: [[1, 2, 3, 4]] },
    { ...weighted, edges: Array.from({ length: 513 }, () => [0, 1, 0]) },
  ]) {
    assert.throws(() => preparePath(invalid), /weighted path/iu);
  }
  const large = Math.floor(Number.MAX_SAFE_INTEGER / 3);
  const problem = preparePath({ vertices: 3, source: 0, target: 2, edges: [[0, 1, large], [1, 2, large]] });
  const solved = problem.solve(problem.policies[0], 10_000);
  assert.equal(solved.status, "solved");
  assert.deepEqual(solved.answer, { distance: 2 * large, route: [0, 1, 2] });
  assert.equal(problem.verify(solved.answer), true);
});

test("version 1 preserves its weighted path policies, answers and archived work counts", () => {
  const prior = preparePath(weighted, 1);
  assert.deepEqual(prior.policies, ["heap-dijkstra", "heap-dijkstra-high-tie", "scan-dijkstra"]);
  assert.equal(Object.hasOwn(prior, "traits"), false);
  for (const [index, policy] of prior.policies.entries()) {
    const expected = { status: "solved", answer: { distance: 5, route: [0, 2, 1, 6] }, work: [72, 77, 101][index] };
    assert.deepEqual(prior.solve(policy, 10_000), expected);
    assert.deepEqual(preparePath(weighted).solve(policy, 10_000), expected);
  }
});

test("version 2 uses a FIFO frontier for uniform positive or zero-weight graphs", () => {
  for (const weight of [0, 17, Math.floor(Number.MAX_SAFE_INTEGER / 6)]) {
    const graph = {
      vertices: 6, source: 0, target: 5,
      edges: [[0, 1], [0, 2], [1, 4], [2, 3], [4, 5], [3, 5], [3, 0]].map(([from, to]) => [from, to, weight]),
    };
    const problem = preparePath(graph, 2);
    assert.deepEqual(problem.policies, ["structural-shortest-path", "heap-dijkstra-high-tie", "scan-dijkstra"]);
    assert.deepEqual(problem.traits, ["uniform-weight"]);
    const result = problem.solve("structural-shortest-path", 10_000);
    assert.equal(result.status, "solved");
    assert.deepEqual(result.answer, { distance: 3 * weight, route: [0, 1, 4, 5] });
    assert.equal(problem.verify(result.answer), true);
    const aliased = preparePath({ ...graph, edges: [...graph.edges].reverse().concat([[0, 1, weight + Number(weight === 0)], [0, 0, 1]]) }, 2);
    assert.equal(aliased.key, problem.key);
    assert.deepEqual(aliased.traits, problem.traits);
    assert.deepEqual(aliased.solve("structural-shortest-path", 10_000), result);
  }
});

test("version 2 charges the same classification cost for each policy including heap fallback", () => {
  const old = preparePath(weighted);
  const problem = preparePath(weighted, 2);
  assert.deepEqual(problem.traits, []);
  for (const [index, policy] of problem.policies.entries()) {
    const baseline = old.solve(old.policies[index], 10_000);
    const actual = problem.solve(policy, 10_000);
    assert.deepEqual(actual, { ...baseline, work: baseline.work + 2 });
    assert.deepEqual(problem.solve(policy, 1), { status: "exhausted", work: 1 });
    assert.deepEqual(problem.solve(policy, actual.work), actual);
    assert.deepEqual(problem.solve(policy, actual.work - 1), { status: "exhausted", work: actual.work - 1 });
  }
});

test("version 2 measures uniform classification, queue operations and traversal before reporting a route", () => {
  const graph = { vertices: 64, source: 0, target: 63,
    edges: Array.from({ length: 63 }, (_, index) => [0, index + 1, 5]) };
  const problem = preparePath(graph, 2);
  const result = problem.solve(problem.policies[0], 10_000);
  const heap = preparePath(graph).solve("heap-dijkstra", 10_000);
  assert.equal(result.status, "solved");
  assert.equal(result.work, 511);
  assert.deepEqual(result.answer, { distance: 5, route: [0, 63] });
  assert.ok(result.work < heap.work);
  assert.deepEqual(problem.solve(problem.policies[0], 62), { status: "exhausted", work: 62 });
  assert.deepEqual(problem.solve(problem.policies[0], result.work - 1), { status: "exhausted", work: result.work - 1 });
  for (const policy of problem.policies.slice(1)) {
    assert.ok(problem.solve(policy, 10_000).work === preparePath(graph).solve(policy, 10_000).work + graph.edges.length);
  }
});

test("version 2 identifies unreachable uniform graphs and handles an empty graph", () => {
  const graph = { vertices: 4, source: 0, target: 3, edges: [[0, 1, 7], [1, 2, 7], [2, 0, 7]] };
  for (const edges of [graph.edges, []]) {
    const problem = preparePath({ ...graph, edges }, 2);
    assert.deepEqual(problem.traits, edges.length ? ["uniform-weight"] : []);
    const result = problem.solve(problem.policies[0], 10_000);
    assert.equal(result.status, "solved");
    assert.deepEqual(result.answer, { distance: null });
    assert.equal(problem.verify(result.answer), true);
  }
});
