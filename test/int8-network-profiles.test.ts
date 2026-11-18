import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveInt8Network } from "../src/int8-network-calibration.ts";

// Layer 0 uses a rounding tie to produce one bit and carries clamp(x, 0, 1).
// Layer 1 resolves a second tie after subtracting the first bit, and carries the gate.
// Layer 2 computes AND. Only a single-rounded first layer then a double-rounded
// second layer can make the tied channel high. Its observable output is then the gate.
const scale = 1073741824;
const common = { inputZeroPoint: 0, outputZeroPoint: 0, activationMin: 0, activationMax: 1 };
const layers = [
  { ...common, weights: [[0], [2]], bias: [1, 0], multipliers: [scale, scale], rightShifts: [1, 0] },
  { ...common, weights: [[-1, 0], [0, 2]], bias: [1, 0], multipliers: [scale, scale], rightShifts: [1, 0] },
  { ...common, weights: [[2, 2]], bias: [-2], multipliers: [scale], rightShifts: [0] },
];

function check(input: number, expected: number) {
  return resolveInt8Network({ schemaVersion: 1, rounding: "infer", layout: "dense",
    layers, inputs: [[input]], expected: [[expected]] });
}

test("agreement of both uniform profiles on all 256 scalar inputs cannot qualify a distinguishable mixed model", () => {
  const { report, program } = check(0, 0);
  assert.equal(report.status, "ambiguous");
  assert.equal(program, null);
  const witness = report.rounding.probe?.witness;
  assert.ok(witness, "Inference must return a distinguishing input for this eight-profile scalar problem.");
  assert.equal(witness.input.length, 1);
  const [x] = witness.input;
  assert.ok(Number.isInteger(x) && x > 0 && x <= 127, "Only positive signed int8 inputs can reveal the difference.");
});

test("an independently known attainable mixed-model observation cannot count as an inconsistent reference", () => {
  const { report, program } = check(1, 1);
  assert.notEqual(report.status, "failed");
  if (report.status === "ambiguous") {
    assert.equal(program, null);
  } else {
    assert.equal(report.status, "passed");
    assert.ok(program);
    for (let x = -128; x <= 127; x++) {
      assert.deepEqual(program.evaluate([x]), [x > 0 ? 1 : 0]);
    }
  }
});
