import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
async function input(t: TestContext, packet: object) {
  const root = await mkdtemp(join(tmpdir(), "ta-logic-trial-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "logic.json");
  await writeFile(path, JSON.stringify(packet));
  return [entry, "--workspace", root, "logic-trial", path];
}

test("qualifies a simplified full adder against every independently specified assignment", async (t) => {
  const totals = Array.from({ length: 8 }, (_, index) => (index & 1) + ((index >> 1) & 1) + (index >> 2));
  const sum = ["xor", ["xor", "a", "b"], "carryIn"];
  const carry = ["or", ["and", "a", "b"], ["and", "carryIn", ["or", "a", "b"]]];
  const args = await input(t, { schemaVersion: 1, inputs: ["a", "b", "carryIn"], outputs: [
    { name: "sum", baseline: ["not", ["not", ["and", true, sum]]], expected: totals.map((n) => n % 2).join("") },
    { name: "carry", baseline: ["or", carry, false], expected: totals.map((n) => Number(n >= 2)).join("") },
  ] });
  const first = execFileSync(process.execPath, args, { encoding: "utf8" });
  const result = JSON.parse(first);
  assert.equal(result.status, "ready");
  assert.equal(result.assignments, 8);
  assert.deepEqual(result.outputs.map(({ candidate }) => candidate.expression), [sum, carry]);
  assert.deepEqual(result.outputs.map(({ baseline, candidate }) => [baseline.operators, candidate.operators]), [[5, 2], [5, 4]]);
  assert.deepEqual(result.outputs.map(({ candidate }) => candidate.firstMismatch), [null, null]);
  assert.equal(execFileSync(process.execPath, args, { encoding: "utf8" }), first);
});

test("synthesizes exclusive-or from its baseline behavior before consulting the truth table", async (t) => {
  const baseline = ["and", ["or", "a", "b"], ["not", ["and", "a", "b"]]];
  const packet = (expected: string) => ({
    schemaVersion: 1, inputs: ["a", "b"], outputs: [{ name: "difference", baseline, expected }],
  });
  const args = await input(t, packet("0110"));
  const data = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }));
  assert.equal(data.status, "ready");
  assert.equal(data.method, "boolean-tree-synthesis@1");
  const [output] = data.outputs;
  assert.equal(output.strategy, "shannon-decomposition");
  assert.deepEqual(output.candidate, {
    expression: ["xor", "a", "b"], operators: 1, depth: 1, matchedAssignments: 4, firstMismatch: null,
  });

  const wrongArgs = await input(t, packet("1110"));
  const wrong = spawnSync(process.execPath, wrongArgs, { encoding: "utf8" });
  assert.equal(wrong.status, 1, wrong.stderr);
  const rejected = JSON.parse(wrong.stdout);
  assert.deepEqual(rejected.reasons, ["truth-table-mismatch"]);
  const [wrongOutput] = rejected.outputs;
  assert.deepEqual(wrongOutput.candidate.expression, output.candidate.expression);
  assert.deepEqual(wrongOutput.candidate.firstMismatch, {
    index: 0, inputs: { a: false, b: false }, expected: true, actual: false,
  });
  assert.deepEqual(wrongOutput.candidate.firstMismatch, wrongOutput.baseline.firstMismatch);
});

test("synthesizes a multiplexer with a selector between the data inputs", async (t) => {
  const baseline = ["or", ["and", "select", "high"], ["and", ["not", "select"], "low"]];
  const expected = Array.from({ length: 8 }, (_, index) => (index & 2) ? index >> 2 : index & 1).join("");
  const args = await input(t, {
    schemaVersion: 1, inputs: ["low", "select", "high"], outputs: [
      { name: "selected", baseline, expected },
      { name: "bypass", baseline: ["xor", "low", "high"], expected: "01011010" },
    ],
  });
  const first = execFileSync(process.execPath, args, { encoding: "utf8" });
  const data = JSON.parse(first);
  assert.equal(data.status, "ready");
  const [selected, bypass] = data.outputs;
  assert.equal(selected.strategy, "shannon-decomposition");
  assert.deepEqual([selected.baseline.operators, selected.candidate.operators], [4, 3]);
  assert.equal(selected.candidate.depth, 3);
  assert.equal(selected.candidate.matchedAssignments, 8);
  assert.equal(bypass.strategy, "tree-rewrite");
  assert.deepEqual(bypass.candidate, bypass.baseline);
  assert.equal(execFileSync(process.execPath, args, { encoding: "utf8" }), first);
});

test("reduces a BCD validity predicate and keeps a shallower interrupt tree", async (t) => {
  const bcd = ["or", ["not", "w"], ["and", "w", ["and", ["not", "v"], ["not", "u"]]]];
  const interrupt = ["or", ["or", "t", ["or", "u", "v"]], ["or", "v", ["or", "w", "x"]]];
  const args = await input(t, {
    schemaVersion: 1, inputs: ["t", "u", "v", "w", "x"], outputs: [
      { name: "valid", baseline: bcd, expected: Array.from({ length: 32 }, (_, index) => Number((index & 15) < 10)).join("") },
      { name: "interrupt", baseline: interrupt, expected: "0" + "1".repeat(31) },
    ],
  });
  const result = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }));
  assert.equal(result.status, "ready");
  const [valid, pending] = result.outputs;
  assert.equal(valid.strategy, "shannon-decomposition");
  assert.deepEqual([valid.baseline.operators, valid.candidate.operators], [6, 5]);
  assert.deepEqual([valid.baseline.depth, valid.candidate.depth], [4, 3]);
  assert.equal(valid.candidate.matchedAssignments, 32);
  assert.equal(pending.strategy, "tree-rewrite");
  assert.equal(pending.candidate.depth, 3);
  assert.deepEqual(pending.candidate, pending.baseline);
});

test("gives the first witness when a simplification preserves an incorrect baseline", async (t) => {
  const args = await input(t, { schemaVersion: 1, inputs: ["x"], outputs: [
    { name: "result", baseline: ["xor", "x", false], expected: "00" },
  ] });
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.status, "rejected");
  assert.deepEqual(data.outputs[0].candidate.firstMismatch, { index: 1, inputs: { x: true }, expected: false, actual: true });
});

test("rejects unchanged work and refuses unknown operators", async (t) => {
  const unchanged = await input(t, { schemaVersion: 1, inputs: ["x"], outputs: [{ name: "r", baseline: "x", expected: "01" }] });
  const same = spawnSync(process.execPath, unchanged, { encoding: "utf8" });
  assert.equal(same.status, 1, same.stderr);
  assert.deepEqual(JSON.parse(same.stdout).reasons, ["no-operator-reduction"]);
  const invalid = await input(t, { schemaVersion: 1, inputs: ["x"], outputs: [
    { name: "r", baseline: ["custom", "x", "x"], expected: "01" },
  ] });
  const unknown = spawnSync(process.execPath, invalid, { encoding: "utf8" });
  assert.equal(unknown.status, 2, unknown.stderr);
  assert.match(unknown.stderr, /logic operator/u);
});
