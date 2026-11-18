import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateInt8Linear } from "../src/int8-linear.ts";

const packet = {
  schemaVersion: 1,
  weights: [[-128, 0, 7], [0, 1, 0]],
  bias: [19, -4],
  inputs: [[-128, 0, 127], [127, -128, -128]],
  expected: [[17292, -4], [-17133, -132]],
};

test("row-major and CSR agree with signed int8 extrema and measure declared storage and source separately", () => {
  const { report, denseC, sparseC } = evaluateInt8Linear(packet);
  assert.equal(report.status, "passed");
  assert.deepEqual(report.shape, { inputFeatures: 3, outputFeatures: 2, vectors: 2 });
  assert.deepEqual(report.verification, { vectorsChecked: 2, outputsChecked: 4, firstMismatch: null });
  assert.equal(report.dense.retainedBytes, 6 + 8);
  assert.equal(report.dense.macsPerVector, 6);
  assert.equal(report.dense.macsTotal, 12);
  assert.equal(report.sparse.nonzeros, 3);
  assert.equal(report.sparse.indexBytes, 6);
  assert.equal(report.sparse.offsetBytes, 12);
  assert.equal(report.sparse.retainedBytes, 3 + 6 + 12 + 8);
  assert.equal(report.sparse.macsPerVector, 3);
  assert.equal(report.sparse.macsTotal, 6);
  assert.equal(report.dense.sourceBytes, Buffer.byteLength(denseC));
  assert.equal(report.sparse.sourceBytes, Buffer.byteLength(sparseC));
  for (const code of [denseC, sparseC]) assert.match(code, /void ta_linear\(const int8_t \*input, int32_t \*output\)/u);
});

test("empty CSR uses addressable placeholder arrays and retains both int32 bias extremes", () => {
  const zero = { schemaVersion: 1, weights: [[0], [0]], bias: [-2147483648, 2147483647],
    inputs: [[-128]], expected: [[-2147483648, 2147483647]] };
  const { report, sparseC } = evaluateInt8Linear(zero);
  assert.equal(report.status, "passed");
  assert.equal(report.sparse.nonzeros, 0);
  assert.equal(report.sparse.indexBytes, 2);
  assert.equal(report.sparse.offsetBytes, 12);
  assert.equal(report.sparse.retainedBytes, 1 + 2 + 12 + 8);
  assert.equal(report.sparse.macsTotal, 0);
  assert.equal(report.dense.retainedBytes, 2 + 8);
  assert.doesNotMatch(sparseC, /static const [^;]*(?:\[0\]|=\s*\{\s*\})/u);
});

test("a wrong declared result returns the first ordered counterexample and still checks every scalar", () => {
  const bad = { ...packet, expected: [[17292, 0], [0, 0]] };
  const { report } = evaluateInt8Linear(bad);
  assert.equal(report.status, "failed");
  assert.deepEqual(report.verification, { vectorsChecked: 2, outputsChecked: 4,
    firstMismatch: { vector: 0, output: 1, expected: 0, reference: -4, dense: -4, sparse: -4 } });
});

test("range proof rejects unsampled inputs that could overflow and admits the tight asymmetric endpoints", () => {
  function single(weight: number, bias: number, vector: number) {
    return { schemaVersion: 1, weights: [[weight]], bias: [bias], inputs: [[vector]], expected: [[weight * vector + bias]] };
  }
  assert.throws(() => evaluateInt8Linear(single(1, 2147483521, 0)), /overflow/iu);
  assert.throws(() => evaluateInt8Linear(single(-1, -2147483522, 0)), /overflow/iu);
  assert.equal(evaluateInt8Linear(single(1, 2147483520, 127)).report.status, "passed");
  assert.equal(evaluateInt8Linear(single(-1, -2147483521, 127)).report.status, "passed");
  assert.throws(() => evaluateInt8Linear({ schemaVersion: 1, weights: [[-128, 127]], bias: [2147483000],
    inputs: [[0, 0]], expected: [[2147483000]] }), /overflow/iu);
});

test("shape, dimensions, integer widths, extra fields, and the total work budget are enforced", () => {
  for (const invalid of [null, [], { ...packet, schemaVersion: 2 }, { ...packet, source: "untrusted" },
    { ...packet, bias: [0] }, { ...packet, bias: [0, 2147483648] }, { ...packet, bias: [NaN, 0] },
    { ...packet, weights: [] }, { ...packet, weights: [[1], []] }, { ...packet, weights: [[128, 0, 0], [0, 1, 0]] },
    { ...packet, inputs: [] }, { ...packet, inputs: [[1, 2, 3.1]] }, { ...packet, inputs: [[1, 2, -129]] },
    { ...packet, expected: [[0, 0]] }, { ...packet, expected: [[0, 0], [0, -2147483649]] },
    { ...packet, weights: [Array(1025).fill(0)] }, { ...packet, weights: Array(257).fill([0]) },
    { ...packet, inputs: Array(257).fill([0, 0, 0]) }, { ...packet, weights: Array(256).fill(Array(257).fill(0)) },
    { ...packet, weights: Array(256).fill(Array(256).fill(0)), bias: Array(256).fill(0),
      inputs: Array(33).fill(Array(256).fill(0)), expected: Array(33).fill(Array(256).fill(0)) },
    { ...packet, inputs: [Array(3), [1, 1, 1]] },
  ]) assert.throws(() => evaluateInt8Linear(invalid));
});

test("a 65,536th nonzero weight is representable by the emitted CSR offset type", () => {
  const weights = Array.from({ length: 256 }, () => Array(256).fill(-128));
  const dense = { schemaVersion: 1, weights, bias: Array(256).fill(0), inputs: [Array(256).fill(-128)],
    expected: [Array(256).fill(4194304)] };
  const { report, sparseC } = evaluateInt8Linear(dense);
  assert.equal(report.status, "passed");
  assert.equal(report.sparse.nonzeros, 65536);
  assert.equal(report.sparse.offsetBytes, 4 * 257);
  assert.match(sparseC, /uint32_t/);
});

test("packets cannot override array iteration or trigger accessors through declarative fields", () => {
  let invoked = 0;
  const field = Object.defineProperty({ ...packet }, "weights", { get() { invoked++; return packet.weights; } });
  assert.throws(() => evaluateInt8Linear(field));
  const accessor = [...packet.weights[0]];
  Object.defineProperty(accessor, 0, { enumerable: true, get() { invoked++; return 1; } });
  assert.throws(() => evaluateInt8Linear({ ...packet, weights: [accessor, packet.weights[1]] }));
  const row = [...packet.weights[0]];
  Object.setPrototypeOf(row, { [Symbol.iterator]() { invoked++; return Array.prototype.values.call(row); } });
  assert.throws(() => evaluateInt8Linear({ ...packet, weights: [row, packet.weights[1]] }));
  assert.equal(invoked, 0);
});
