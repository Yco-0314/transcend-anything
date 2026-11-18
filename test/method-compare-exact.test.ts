import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const arms = ["inherited", "reset", "frozen", "reference"].map(role => ({ id: role, role }));
const byArm = (values: unknown[]) => Object.fromEntries(arms.map((arm, index) => [arm.id, values[index]]));
const returned = (output: unknown) => ({ status: "returned", output });
const failed = { status: "failed" };
const unscored = { status: "unscored" };

function score(rows: unknown[][], labels: unknown[], editReferences?: (raw: string) => string) {
  const dir = mkdtempSync(join(tmpdir(), "ta-compare-reference-"));
  try {
    function packet(name: string, value: unknown, edit?: (raw: string) => string) {
      let bytes = JSON.stringify(value);
      if (edit) bytes = edit(bytes);
      writeFileSync(join(dir, name), bytes);
      return [name, digest(bytes)];
    }
    const costs = byArm(arms.map(() => ({ checks: null })));
    const rounds = rows.map((_, i) => ({ id: "round-" + i, tasks: [{ id: "task-" + i, cohortSha256: digest("task " + i) }] }));
    const p = packet("p", { schemaVersion: 1, arms, costUnits: ["checks"], rounds });
    const o = packet("o", { schemaVersion: 1, protocolSha256: p[1], setupCosts: costs,
      rounds: rounds.map((r, i) => ({ id: r.id, costs, outcomes: [{ id: r.tasks[0].id, results: byArm(rows[i]) }] })) },
      raw => raw.replaceAll('"signed-zero"', "-0"));
    const r = packet("r", { schemaVersion: 1, protocolSha256: p[1], observationsSha256: o[1], labels }, editReferences);
    return spawnSync(process.execPath, [cli, "method-compare", ...p, ...o, "--references", ...r], {
      cwd: dir, encoding: "utf8", timeout: 15_000
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("identical returned JSON contributes zero paired difference before the answer arrives", () => {
  const run = score([
    [returned({ a: ["signed-zero", null], b: 1 }), returned({ b: 1, a: [0, null] }), failed, unscored],
    [returned(null), returned(false), failed, unscored]
  ], [{ id: "task-1", expected: null }]);
  assert.equal(run.status, 0, run.stderr);
  const { comparisons } = JSON.parse(run.stdout);
  assert.deepEqual(comparisons.reset.byRound[0].net, { lower: 0, upper: 0, direction: "tie" });
  assert.deepEqual(comparisons.reset.pooled.net, { lower: 1, upper: 1, direction: "ahead" });
  assert.deepEqual(comparisons.frozen.pooled.net, { lower: 1, upper: 2, direction: "ahead" });
  assert.deepEqual(comparisons.reference.pooled.net, { lower: -1, upper: 2, direction: "undetermined" });
});

test("a separate reference packet supplies the scoring strata and preserves array order", () => {
  const rows = [
    [returned({ values: [1, 2] }), returned({ values: [2, 1] }), returned("1"), returned(1)],
    [returned({ values: [2, 1] }), returned({ values: [1, 2] }), failed, unscored]
  ];
  const labels = [
    { id: "task-1", expected: { values: [1, 2] }, stratum: "south" },
    { id: "task-0", expected: { values: [1, 2] }, stratum: "north" }
  ];
  const scored = score(rows, labels);
  assert.equal(scored.status, 0, scored.stderr);
  const report = JSON.parse(scored.stdout);
  assert.equal(report.stratumSource, "references");
  assert.deepEqual(report.comparisons.reset.byStratum.map((group: { stratum: string; net: { direction: string } }) =>
    [group.stratum, group.net.direction]).sort(), [["north", "ahead"], ["south", "behind"]]);
  assert.deepEqual(report.comparisons.reset.pooled.net, { lower: 0, upper: 0, direction: "tie" });
  assert.equal(score(rows, labels.slice(0, 1)).status, 2);
  assert.equal(score(rows, [labels[0], labels[0]]).status, 2);
  assert.equal(score(rows, [...labels, { id: "additional", expected: null }]).status, 2);
  assert.equal(score(rows, labels, raw => raw.replace(/"observationsSha256":"[a-f0-9]{64}"/u,
    '"observationsSha256":"' + digest("unrelated observations") + '"')).status, 2);
});

test("exact comparison rejects malformed run arms and excessive values in answers or outputs", () => {
  const armRow = (first: unknown) => [first, failed, unscored, returned(null)];
  const pair = (first: unknown) => [armRow(first), armRow(returned("ok"))];
  assert.equal(score(pair({ status: "returned" }), []).status, 2);
  assert.equal(score(pair({ status: "unscored", output: null }), []).status, 2);
  const tooMany = Array(65_536).fill(false);
  assert.equal(score(pair(returned(tooMany)), []).status, 2);
  assert.equal(score(pair(returned(0)), [{ id: "task-0", expected: tooMany }]).status, 2);
  let nested: unknown = true;
  for (let depth = 0; depth < 65; depth++) nested = [nested];
  assert.equal(score(pair(returned(nested)), []).status, 2);
  assert.equal(score(pair(returned(0)), [{ id: "task-0", expected: "large" }],
    raw => raw.replace('"large"', "1e999")).status, 2);
});
