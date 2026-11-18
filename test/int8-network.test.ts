import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compileInt8Network } from "../src/int8-network.ts";

function packet() {
  const scale = { multipliers: [1073741824, 1073741824], rightShifts: [0, 0], activationMin: -128, activationMax: 127 };
  return { schemaVersion: 1, rounding: "single-rounding", layout: "dense",
    layers: [
      { ...scale, weights: [[2, -2], [2, -2]], bias: [0, 4], inputZeroPoint: 3, outputZeroPoint: -1 },
      { ...scale, weights: [[2, 0], [0, 2]], bias: [0, 0], inputZeroPoint: -1, outputZeroPoint: 0 },
    ], inputs: [[5, 2], [-2, 3]], expected: [[3, 5], [-5, -3]] };
}

function verifyC(source: string, verifier: string) {
  const dir = mkdtempSync(join(tmpdir(), "ta-int8-network-"));
  try {
    writeFileSync(join(dir, "network.c"), source);
    writeFileSync(join(dir, "verify.c"), verifier);
    const build = spawnSync("/usr/bin/cc", ["-std=c11", "-pedantic", "-Werror", "-Wall", "-Wextra", "-O2",
      "network.c", "verify.c", "-o", "verify"], { cwd: dir, encoding: "utf8", timeout: 30_000 });
    assert.equal(build.status, 0, build.stderr);
    const run = spawnSync(join(dir, "verify"), [], { encoding: "utf8", timeout: 30_000 });
    assert.ifError(run.error);
    return { status: run.status, report: JSON.parse(run.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("dense two-layer zero-point propagation matches hand-computed final vectors in JavaScript and C11",
  { skip: !existsSync("/usr/bin/cc") }, () => {
    const result = compileInt8Network(packet());
    assert.equal(result.report.status, "passed");
    assert.equal(result.report.equivalent, true);
    assert.equal(result.report.verification.accumulatorsChecked, 8);
    assert.equal(result.report.verification.outputsChecked, 4);
    assert.deepEqual(result.evaluate([0, 1]), [-1, 1]);
    assert.deepEqual(verifyC(result.source, result.verifier), { status: 0, report: { status: "passed", checkedOutputs: 4 } });
  });

test("direct and factored kernels report their selected integer operations and preserve final outputs",
  { skip: !existsSync("/usr/bin/cc") }, () => {
    for (const layout of ["direct", "factored"]) {
      const fixture = packet();
      fixture.layout = layout;
      const result = compileInt8Network(fixture);
      const counts = result.report.layers.map(layer => [layer.multiplicationsPerVector, layer.additionsPerVector]);
      assert.deepEqual(counts, layout === "factored" ? [[2, 3], [2, 2]] : [[4, 4], [2, 2]]);
      assert.equal(verifyC(result.source, result.verifier).status, 0);
    }
  });

test("mixed per-layer rounding reproduces an output that neither uniform mode yields",
  { skip: !existsSync("/usr/bin/cc") }, () => {
    const base = { bias: [0, 0], inputZeroPoint: 0, outputZeroPoint: 0, multipliers: [1073741824, 1073741824],
      activationMin: -128, activationMax: 127 };
    const fixture = { schemaVersion: 1, layout: "dense", rounding: "single-rounding", inputs: [[1, 1]], expected: [[0, 1]],
      layers: [{ ...base, weights: [[1, 0], [0, 2]], rightShifts: [1, 0] },
        { ...base, weights: [[2, 0], [0, 1]], rightShifts: [0, 1] }] };
    assert.deepEqual(compileInt8Network(fixture).evaluate([1, 1]), [0, 0]);
    assert.deepEqual(compileInt8Network({ ...fixture, rounding: "double-rounding" }).evaluate([1, 1]), [1, 1]);
    const mixed = compileInt8Network({ ...fixture, layers: [fixture.layers[0], { ...fixture.layers[1], rounding: "double-rounding" }] });
    assert.deepEqual(mixed.evaluate([1, 1]), [0, 1]);
    assert.deepEqual(mixed.report.layers.map(l => l.rounding), ["single-rounding", "double-rounding"]);
    assert.equal(verifyC(mixed.source, mixed.verifier).status, 0);
  });

test("counterexamples report every final mismatch and preserve the first in vector/output order",
  { skip: !existsSync("/usr/bin/cc") }, () => {
    const fixture = packet();
    fixture.expected = [[3, -1], [2, 9]];
    const result = compileInt8Network(fixture);
    const firstMismatch = { vector: 0, output: 1, expected: -1, actual: 5 };
    assert.equal(result.report.status, "failed");
    assert.equal(result.report.equivalent, false);
    assert.deepEqual(result.report.verification.firstMismatch, firstMismatch);
    assert.equal(result.report.verification.mismatches, 3);
    assert.deepEqual(verifyC(result.source, result.verifier), { status: 1,
      report: { status: "failed", checkedOutputs: 4, mismatches: 3, firstMismatch } });
    assert.deepEqual(JSON.parse(JSON.stringify(result.report)), result.report);
  });

test("the verifier detects omitted writes even when the expected output is zero",
  { skip: !existsSync("/usr/bin/cc") }, () => {
    const fixture = packet();
    fixture.expected = fixture.inputs.map(() => [0, 0]);
    const { verifier } = compileInt8Network(fixture);
    const broken = "#include <stdint.h>\nvoid ta_network(const int8_t *i, int8_t *o){(void)i; (void)o;}\n";
    assert.equal(verifyC(broken, verifier).report.mismatches, 4);
  });

test("validation rejects incompatible adjacencies, unknown fields and out-of-domain integers", () => {
  const fixture = packet();
  const [a, b] = fixture.layers;
  for (const bad of [
    { ...fixture, rounding: "other" }, { ...fixture, layout: null }, { ...fixture, extra: 1 },
    { ...fixture, expected: [[3, 5]] }, { ...fixture, expected: [[3, 128], [-5, -3]] }, { ...fixture, layers: [] },
    { ...fixture, inputs: [[5, 2], [false, 3]] }, { ...fixture, layers: Array(33).fill(a) },
    { ...fixture, inputs: [[, 2], [-2, 3]] },
    ...[{ unknownParameter: 0 }, { rounding: undefined }, { rounding: null }, { inputZeroPoint: 9 },
      { weights: [[2], [1]] }, { bias: [0] }, { weights: [[2, 0], [0]] }, { multipliers: [0, 1] },
      { rightShifts: [-1, 3] }, { rightShifts: [3, 32] }, { bias: [3.5, 0] }, { outputZeroPoint: 128 },
      { activationMax: -3, activationMin: -2 }].map(change => ({ ...fixture, layers: [a, { ...b, ...change }] })),
  ]) assert.throws(() => compileInt8Network(bad));
  let touched = false;
  const accessor = { ...b, get bias() { touched = true; return [0, 0]; } };
  assert.throws(() => compileInt8Network({ ...fixture, layers: [a, accessor] }));
  assert.equal(touched, false);
});

test("overflow proofs cover centered bias and legal input values absent from the fixture", () => {
  const layer = { weights: [[1]], bias: [2147483647], inputZeroPoint: -1, outputZeroPoint: 0,
    multipliers: [1], rightShifts: [0], activationMin: -128, activationMax: 127 };
  const base = { schemaVersion: 1, rounding: "single-rounding", layout: "dense", inputs: [[0]], expected: [[1]] };
  assert.throws(() => compileInt8Network({ ...base, layers: [layer] }), /folded bias/u);
  assert.throws(() => compileInt8Network({ ...base, layers: [{ ...layer, inputZeroPoint: 0, bias: [2147483521] }] }), /overflow/u);
  assert.equal(compileInt8Network({ ...base, layers: [{ ...layer, inputZeroPoint: 0, bias: [2147483520] }] }).report.status, "passed");
});

test("global verification and coefficient limits include every layer, with equality accepted", () => {
  const width = 256, zeros = Array(width).fill(0);
  const layer = { weights: Array(width).fill(zeros), bias: zeros, inputZeroPoint: 0, outputZeroPoint: 0,
    multipliers: Array(width).fill(1), rightShifts: zeros, activationMin: -128, activationMax: 127 };
  const fixture = { schemaVersion: 1, rounding: "single-rounding", layout: "dense", layers: [layer],
    inputs: Array(32).fill(zeros), expected: Array(32).fill(zeros) };
  assert.equal(compileInt8Network(fixture).report.coefficientsPerVector, 65536);
  assert.throws(() => compileInt8Network({ ...fixture, inputs: Array(33).fill(zeros), expected: Array(33).fill(zeros) }), /work limit/u);
  assert.throws(() => compileInt8Network({ ...fixture, inputs: [zeros], expected: [zeros], layers: [layer, layer] }), /coefficient/u);
});

test("probes share the verified model without aliasing caller-owned weights or bypassing input validation", () => {
  const fixture = packet();
  const result = compileInt8Network(fixture);
  fixture.layers[0].weights[0][0] = -128;
  fixture.layers[1].multipliers[0] = 1;
  const vector = [0, 1];
  const answer = result.evaluate(vector);
  assert.deepEqual(answer, [-1, 1]);
  answer.fill(10);
  assert.deepEqual(result.evaluate(vector), [-1, 1]);
  assert.deepEqual(vector, [0, 1]);
  assert.throws(() => result.evaluate([0]));
  assert.throws(() => result.evaluate([0, 128]));
});
