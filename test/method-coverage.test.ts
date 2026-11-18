import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const names = ["constructor", "reset", "frozen", "toString"];
const arms = names.map((id, i) => ({ id, role: ["inherited", "reset", "frozen", "reference"][i] }));
const byArm = (values: unknown[]) => Object.fromEntries(names.map((name, i) => [name, values[i]]));

function run(rows: unknown[][], labels?: { id: string; expected: unknown }[]) {
  const cwd = mkdtempSync(join(tmpdir(), "ta-method-coverage-"));
  try {
    function save(file: string, value: unknown) {
      const body = JSON.stringify(value);
      writeFileSync(join(cwd, file), body);
      return [file, sha(body)];
    }
    const cases = rows.map((_, i) => ({ id: "q" + i, cohortSha256: sha(String(i)) }));
    const costs = byArm(names.map(() => ({ runs: null })));
    const protocol = save("protocol", { schemaVersion: 1, arms, costUnits: ["runs"], rounds: [
      { id: "first", tasks: cases }, { id: "empty", tasks: [] }
    ] });
    const observations = save("observations", { schemaVersion: 1, protocolSha256: protocol[1], setupCosts: costs,
      rounds: [{ id: "empty", costs, outcomes: [] }, { id: "first", costs, outcomes: rows.map((values, i) =>
        ({ id: cases[i].id, [labels ? "results" : "passed"]: byArm(values) })) }] });
    const args = ["method-compare", ...protocol, ...observations];
    if (labels) args.push("--references", ...save("references", {
      schemaVersion: 1, protocolSha256: protocol[1], observationsSha256: observations[1], labels
    }));
    const result = spawnSync(process.execPath, [cli, ...args, "--coverage"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).coverage;
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

test("coverage distinguishes a missing method from selecting the wrong method on reviewed tasks", () => {
  const coverage = run([[false, true, false, false], [false, false, false, false], [null, null, false, false]]);
  assert.deepEqual(coverage.pooled, { tasks: 3, reachable: 1, commonFailures: 1, unresolved: 1, oraclePasses: { lower: 1, upper: 2 } });
  assert.deepEqual(coverage.commonFailureIds, ["q1"]);
  assert.deepEqual(coverage.unresolvedIds, ["q2"]);
  assert.deepEqual(coverage.byRound[0], { id: "first", ...coverage.pooled });
  assert.deepEqual(coverage.byRound[1], { id: "empty", tasks: 0, reachable: 0, commonFailures: 0, unresolved: 0,
    oraclePasses: { lower: 0, upper: 0 } });
  assert.deepEqual(coverage.switchGain, { constructor: { lower: 1, upper: 2 }, reset: { lower: 0, upper: 1 },
    frozen: { lower: 1, upper: 2 }, toString: { lower: 1, upper: 2 } });
});

test("the possible gains for switching methods respect a shared answer and missing executions", () => {
  const ret = (output: string | null) => ({ status: "returned", output });
  const failed = { status: "failed" }, absent = { status: "unscored" };
  const rows = [
    [ret("same"), ret("same"), ret("same"), ret("same")],
    [ret("a"), ret("a"), ret("b"), failed],
    [failed, failed, absent, failed],
    [ret("x"), failed, ret(null), absent],
    [failed, ret("x"), ret("x"), failed],
    [absent, absent, absent, absent]
  ];
  const labels = [{ id: "q3", expected: "x" }, { id: "q4", expected: null }];
  const actual = run(rows, labels);
  // Enumerate one shared answer for all returned outputs and independent verdicts for missing executions.
  const possibilities = rows.map((row, i) => {
    const label = labels.find(r => r.id === "q" + i);
    const answers = label ? [label.expected] : ["a", "b", "same", "x", null, "other"];
    return answers.flatMap(answer => Array.from({ length: 16 }, (_, mask) => row.map((arm, j) =>
      arm.status === "unscored" ? Boolean(mask & (1 << j)) : "output" in arm && arm.output === answer)));
  });
  function sums(outcome: (v: boolean[]) => boolean) {
    const ranges = possibilities.map(choices => choices.map(v => Number(outcome(v))));
    return { lower: ranges.reduce((sum, values) => sum + Math.min(...values), 0),
      upper: ranges.reduce((sum, values) => sum + Math.max(...values), 0) };
  }
  assert.deepEqual(actual.pooled.oraclePasses, sums(v => v.some(Boolean)));
  assert.deepEqual(actual.commonFailureIds, ["q4"]);
  assert.deepEqual(actual.unresolvedIds, ["q0", "q1", "q2", "q5"]);
  for (const [index, arm] of names.entries()) {
    assert.deepEqual(actual.switchGain[arm], sums(v => !v[index] && v.some(Boolean)), arm);
  }
});
