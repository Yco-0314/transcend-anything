import assert from "node:assert/strict";
import { test } from "node:test";
import { planProbe, type ProbeCatalog } from "../src/probe-planner.ts";

const catalog: ProbeCatalog = {
  candidates: ["A", "B", "C", "D"],
  probes: [
    { id: "scan-all", cost: 8, outcomes: ["A", "B", "C", "D"] },
    { id: "flat", cost: 1, outcomes: ["x", "x", "x", "x"] },
    { id: "pair", cost: 2, outcomes: ["left", "left", "right", "right"] },
    { id: "one", cost: 1, outcomes: ["no", "no", "no", "yes"] },
  ],
};

test("first returns the first affordable discriminating experiment and its outcomes", () => {
  const report = planProbe(catalog, [], [0, 0, 0, 0], "first", 2);
  assert.equal(report.status, "probe");
  assert.deepEqual(report.next, {
    probe: "pair", cost: 2, branches: [
      { outcome: "left", count: 2, mass: "2" }, { outcome: "right", count: 2, mass: "2" },
    ], score: { numerator: "8", denominator: "32" },
  });
  assert.deepEqual(report.candidates, catalog.candidates);
  assert.equal(report.spent, 0);
  assert.equal(report.remaining, 2);
  assert.equal(report.predictionComparisons, 8);
});

test("balanced and learned compare the expected fraction of mass eliminated per cost unit", () => {
  const choices = { ...catalog, probes: [catalog.probes[0], { ...catalog.probes[2], cost: 1 }, catalog.probes[3]] };
  const counts = [0, 0, 0, 10];
  assert.equal(planProbe(choices, [], counts, "balanced", 8).next?.probe, "pair");
  const learned = planProbe(choices, [], counts, "learned", 8);
  assert.equal(learned.next?.probe, "one");
  assert.deepEqual(learned.next?.branches, [{ outcome: "no", count: 3, mass: "3" }, { outcome: "yes", count: 1, mass: "11" }]);
  assert.deepEqual(learned.next?.score, { numerator: "66", denominator: "196" });
  assert.equal(learned.predictionComparisons, 12);
});

test("actual observations persist, charge repeated observations, and resolve only surviving candidates", () => {
  const answered = { probe: "one", outcome: "yes" };
  const r = planProbe(catalog, [answered, answered], [99, 99, 99, 0], "learned", 2);
  assert.deepEqual(r, { status: "identified", candidates: ["D"], spent: 2, remaining: 0, predictionComparisons: 4, next: null });
  const contradictory = planProbe(catalog, [answered, { probe: "one", outcome: "no" }], [0, 0, 0, 0], "first", 3);
  assert.equal(contradictory.status, "contradiction");
  assert.deepEqual(contradictory.candidates, []);
  assert.equal(contradictory.spent, 2);
  assert.equal(planProbe(catalog, [{ probe: "one", outcome: "outside" }], [0, 0, 0, 0], "balanced", 2).status, "contradiction");
  assert.throws(() => planProbe(catalog, [answered, answered], [0, 0, 0, 0], "first", 1), /budget/i);
  assert.throws(() => planProbe(catalog, [{ probe: "missing", outcome: "yes" }], [0, 0, 0, 0], "balanced", 3), /unknown probe/i);
});

test("budget exhaustion depends on an unobserved distinguishing probe anywhere in the catalog", () => {
  const observations = [{ probe: "pair", outcome: "left" }];
  const counts = [1000, 0, 0, 0];
  const exhausted = planProbe(catalog, observations, counts, "learned", 3);
  assert.equal(exhausted.status, "budget-exhausted");
  assert.deepEqual(exhausted.candidates, ["A", "B"]);
  assert.deepEqual([exhausted.spent, exhausted.remaining, exhausted.next], [2, 1, null]);
  const equivalent = planProbe({ ...catalog, probes: catalog.probes.slice(1) }, observations, counts, "learned", 2);
  assert.equal(equivalent.status, "equivalent-on-catalog");
  assert.deepEqual(equivalent.candidates, ["A", "B"]);
  assert.equal(equivalent.next, null);
  assert.equal(planProbe(catalog, observations, counts, "learned", 10).next?.probe, "scan-all");
});

test("one unit of weighted separation breaks a floating-point tie and reserved property names remain ordinary IDs", () => {
  const limit = Number.MAX_SAFE_INTEGER;
  const c = {
    candidates: ["__proto__", "constructor", "small"],
    probes: [
      { id: "constructor", cost: 1, outcomes: ["no", "yes", "no"] },
      { id: "__proto__", cost: 1, outcomes: ["__proto__", "no", "no"] },
    ],
  };
  // The two gains differ by precisely 2 at magnitude 2^107.
  const counts = [limit, limit - 1, 0];
  const next = planProbe(c, [], counts, "learned", 1).next;
  assert.equal(next?.probe, "__proto__");
  assert.equal(next?.branches[0].mass, "9007199254740992");
  const r = planProbe(c, [{ probe: "__proto__", outcome: "__proto__" }], counts, "learned", 1);
  assert.deepEqual(r.candidates, ["__proto__"]);
  assert.equal(r.status, "identified");
});

test("the full 128-by-1024 table is bounded and a 128-way outcome is preserved", () => {
  const candidates = Array.from({ length: 128 }, (_, i) => String(i));
  const flat = Array<string>(128).fill("__proto__");
  const probes = Array.from({ length: 1024 }, (_, i) => ({
    id: String(i), cost: 1_000_000_000, outcomes: i === 1023 ? candidates : flat,
  }));
  const maxima = Array<number>(128).fill(Number.MAX_SAFE_INTEGER);
  const r = planProbe({ candidates, probes }, [], maxima, "learned", 1_000_000_000);
  assert.equal(r.predictionComparisons, 128 * 1024);
  assert.equal(r.next?.branches.length, 128);
  assert.equal(r.next?.probe, "1023");
  const mass = 128n * (BigInt(Number.MAX_SAFE_INTEGER) + 1n);
  assert.equal(r.next?.score.denominator, String(mass ** 2n * 1_000_000_000n));
});

test("every pair of three-way tests on three candidates agrees with an ordered-pair scoring oracle", () => {
  const candidates = ["a", "b", "c"];
  const patterns = Array.from({ length: 27 }, (_, code) => candidates.map((_, i) => String(Math.floor(code / 3 ** i) % 3)));
  for (const [i, a] of patterns.entries()) {
    for (const [j, b] of patterns.entries()) {
      const probes = [{ id: "a", cost: 1, outcomes: a }, { id: "b", cost: 1 + j % 3, outcomes: b }];
      const counts = [0, i % 7, (i + j) % 11];
      const budget = (i + j) % 4;
      for (const strategy of ["first", "balanced", "learned"] as const) {
        const scores = probes.map(probe => {
          let different = 0n, total = 0n;
          for (let left = 0; left < 3; left++) {
            for (let right = 0; right < 3; right++) {
              const pair = strategy === "learned" ? BigInt((counts[left] + 1) * (counts[right] + 1)) : 1n;
              total += pair;
              if (probe.outcomes[left] !== probe.outcomes[right]) different += pair;
            }
          }
          return { id: probe.id, cost: probe.cost, gain: different, denominator: total * BigInt(probe.cost) };
        });
        const eligible = scores.filter(p => p.gain > 0n && p.cost <= budget);
        if (strategy !== "first") {
          eligible.sort((x, y) => Number(y.gain * x.denominator - x.gain * y.denominator));
        }
        const r = planProbe({ candidates, probes }, [], counts, strategy, budget);
        const best = eligible[0];
        assert.equal(r.next?.probe, best?.id);
        if (best) {
          assert.equal(r.status, "probe");
          assert.deepEqual(r.next?.score, { numerator: String(best.gain), denominator: String(best.denominator) });
        } else {
          assert.equal(r.status, scores.some(s => s.gain > 0n) ? "budget-exhausted" : "equivalent-on-catalog");
        }
      }
    }
  }
});
