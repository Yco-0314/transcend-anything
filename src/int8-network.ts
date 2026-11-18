import { synthesizeInt8Kernels } from "./int8-linear-synthesis.ts";
import { cArray, evaluateInt8Linear } from "./int8-linear.ts";
import { requantizationC, requantizeInt8, type RequantizationMode } from "./int8-requantization.ts";

const int32Min = -2147483648;
const int32Max = 2147483647;
const layerKeys = ["weights", "bias", "inputZeroPoint", "outputZeroPoint", "multipliers", "rightShifts", "activationMin", "activationMax"];

function record(value: unknown, keys: string[], name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
      || Reflect.ownKeys(value).length !== keys.length || !keys.every(key => {
        const field = Object.getOwnPropertyDescriptor(value, key);
        return field?.enumerable && Object.hasOwn(field, "value");
      })) throw new Error(`Invalid ${name} JSON fields.`);
  return value as Record<string, unknown>;
}

function array(value: unknown, limit: number, name: string): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < 1 || value.length > limit
      || Reflect.ownKeys(value).length !== value.length + 1) throw new Error(`Invalid ${name} array or length.`);
  for (let i = 0; i < value.length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, i);
    if (!item?.enumerable || !Object.hasOwn(item, "value")) throw new Error(`Invalid ${name} element.`);
  }
  return value;
}

function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name} integer (expected ${min} through ${max}).`);
  }
  return value === 0 ? 0 : value;
}

function vector(value: unknown, size: number, name: string, min = -128, max = 127) {
  const row = array(value, size, name);
  if (row.length !== size) throw new Error(`Invalid ${name} width.`);
  return row.map(cell => integer(cell, min, max, name));
}

function roundingMode(value: unknown): RequantizationMode {
  if (value !== "single-rounding" && value !== "double-rounding") throw new Error("Unsupported int8 network rounding.");
  return value;
}

function parse(packet: unknown) {
  const p = record(packet, ["schemaVersion", "rounding", "layout", "layers", "inputs", "expected"], "int8 network");
  const rounding = roundingMode(p.rounding), layout = p.layout;
  if (p.schemaVersion !== 1 || (layout !== "dense" && layout !== "direct" && layout !== "factored")) {
    throw new Error("Unsupported int8 network version, rounding or layout.");
  }
  const inputs = array(p.inputs, 256, "inputs"), expected = array(p.expected, 256, "expected");
  if (inputs.length !== expected.length) throw new Error("Each input requires one expected output.");
  let coefficientsPerVector = 0;
  let previousWidth: number | undefined, previousZeroPoint: number | undefined;
  const layers = array(p.layers, 32, "layers").map((value, index) => {
    const override = value !== null && typeof value === "object" && Object.hasOwn(value, "rounding");
    const layer = record(value, override ? [...layerKeys, "rounding"] : layerKeys, `layer ${index}`);
    const mode = override ? roundingMode(layer.rounding) : rounding;
    const rows = array(layer.weights, 256, "weights");
    const width = array(rows[0], 1024, "weight row").length;
    const coefficients = width * rows.length;
    coefficientsPerVector += coefficients;
    if (coefficientsPerVector > 65536 || coefficientsPerVector * inputs.length > 2097152) {
      throw new Error("Int8 network coefficient or verification work limit exceeded.");
    }
    const inputZeroPoint = integer(layer.inputZeroPoint, -128, 127, "inputZeroPoint");
    const outputZeroPoint = integer(layer.outputZeroPoint, -128, 127, "outputZeroPoint");
    if (index && (previousWidth !== width || previousZeroPoint !== inputZeroPoint)) {
      throw new Error(`Layer ${index} input width and zero point must match the preceding output.`);
    }
    previousWidth = rows.length;
    previousZeroPoint = outputZeroPoint;
    const activationMin = integer(layer.activationMin, -128, 127, "activationMin");
    const activationMax = integer(layer.activationMax, -128, 127, "activationMax");
    if (activationMin > activationMax) throw new Error("Invalid activation interval.");
    const weights = rows.map(row => vector(row, width, "weight row"));
    const bias = vector(layer.bias, rows.length, "bias", int32Min, int32Max);
    const folded = weights.map((row, r) => integer(bias[r] - inputZeroPoint * row.reduce((sum, w) => sum + w, 0),
      int32Min, int32Max, "zero-point folded bias"));
    return { rounding: mode, weights, bias, folded, width, inputZeroPoint, outputZeroPoint, activationMin, activationMax,
      multipliers: vector(layer.multipliers, rows.length, "multipliers", 1, int32Max),
      rightShifts: vector(layer.rightShifts, rows.length, "rightShifts", 0, 31) };
  });
  const inputFeatures = layers[0].width, outputFeatures = layers[layers.length - 1].bias.length;
  return { rounding, layout, layers, inputFeatures, outputFeatures, coefficientsPerVector,
    inputs: inputs.map(row => vector(row, inputFeatures, "input")), expected: expected.map(row => vector(row, outputFeatures, "expected")) };
}

type Layer = ReturnType<typeof parse>["layers"][number];

function rawSums(layer: Layer, input: number[]) {
  // At most 1024 int8-by-centered-int8 products plus an int32 bias fit exactly in a JS number.
  return layer.weights.map((row, r) => row.reduce((sum, w, c) => sum + w * (input[c] - layer.inputZeroPoint), layer.bias[r]));
}

function quantize(layer: Layer, sums: number[], mode = layer.rounding) {
  return sums.map((sum, r) => requantizeInt8(sum, layer.multipliers[r], layer.rightShifts[r],
    layer.outputZeroPoint, layer.activationMin, layer.activationMax, mode));
}

function kernel(layer: Layer, layout: string, dense: string) {
  const coefficients = layer.bias.length * layer.width;
  if (layout === "dense") return { source: dense, multiplications: coefficients, additions: coefficients };
  const synthesized = synthesizeInt8Kernels(layer.weights, layer.folded);
  return layout === "direct" ? { source: synthesized.directC, ...synthesized.report.direct }
    : { source: synthesized.factoredC, ...synthesized.report.factored };
}

function modePrefix(mode: RequantizationMode) {
  return mode === "single-rounding" ? "ta_single_" : "ta_double_";
}

function checkProgram(inputs: number[][], expected: number[][]) {
  const width = inputs[0].length, outputs = expected[0].length;
  return [
    "#include <stdint.h>", "#include <stdio.h>", "void ta_network(const int8_t *, int8_t *);",
    cArray("int8_t", "samples", inputs.flat()), cArray("int8_t", "expected", expected.flat()),
    String.raw`
int main(void) {
    int8_t result[${outputs}];
    unsigned long mismatches = 0;
    unsigned first_v = 0, first_r = 0;
    int first_want = 0, first_got = 0;
    for (unsigned v = 0; v < ${inputs.length}u; ++v) {
        const int8_t *want = expected + v * ${outputs}ul;
        for (unsigned r = 0; r < ${outputs}u; ++r) result[r] = want[r] == 0 ? 1 : 0;
        ta_network(samples + v * ${width}ul, result);
        for (unsigned r = 0; r < ${outputs}u; ++r) {
            if (result[r] == want[r]) continue;
            if (mismatches == 0) {
                first_v = v;
                first_r = r;
                first_want = (int)want[r];
                first_got = (int)result[r];
            }
            ++mismatches;
        }
    }
    if (mismatches) {
        printf("{\"status\":\"failed\",\"checkedOutputs\":%lu,\"mismatches\":%lu,\"firstMismatch\":"
               "{\"vector\":%u,\"output\":%u,\"expected\":%d,\"actual\":%d}}\n",
               ${inputs.length * outputs}ul, mismatches, first_v, first_r, first_want, first_got);
        return 1;
    }
    printf("{\"status\":\"passed\",\"checkedOutputs\":%lu}\n", ${inputs.length * outputs}ul);
    return 0;
}
`,
  ].join("\n");
}

export function compileInt8Network(packet: unknown) {
  const { rounding, layout, layers, inputs, expected, inputFeatures, outputFeatures, coefficientsPerVector } = parse(packet);
  const units = ["#include <stdint.h>"];
  for (const mode of new Set(layers.map(layer => layer.rounding))) {
    const prefix = modePrefix(mode);
    units.push(requantizationC(mode).replace(/\bta_/gu, prefix)
      .replace("int8_t " + prefix + "requantize(", "static int8_t " + prefix + "requantize("));
  }
  const maxRows = Math.max(...layers.map(layer => layer.bias.length));
  const driver = ["void ta_network(const int8_t *input, int8_t *output) {", `    int32_t sums[${maxRows}];`];
  if (layers.length > 1) driver.push(`    int8_t intermediate[${maxRows}];`);
  let vectors = inputs, accumulatorsChecked = 0;
  const layerReports = layers.map((layer, index) => {
    const rows = layer.bias.length;
    const sums = vectors.map(input => rawSums(layer, input));
    // The linear evaluator proves every partial sum safe for every int8 input and independently compares
    // its folded-bias BigInt oracle and kernel references with the raw centered dot products above.
    const checked = evaluateInt8Linear({ schemaVersion: 1, weights: layer.weights, bias: layer.folded, inputs: vectors, expected: sums });
    if (checked.report.status !== "passed") throw new Error(`Layer ${index} reference accumulators disagree.`);
    const prefix = `ta_l${index}_`;
    const selected = kernel(layer, layout, checked.denseC);
    units.push(selected.source.replace(/\bta_/gu, prefix).replace("void " + prefix + "linear(", "static void " + prefix + "linear("),
      cArray("int32_t", prefix + "mul", layer.multipliers), cArray("uint8_t", prefix + "shift", layer.rightShifts));
    const target = index + 1 === layers.length ? "output" : "intermediate";
    driver.push(`    ${prefix}linear(${index === 0 ? "input" : "intermediate"}, sums);`,
      `    for (unsigned r = 0; r < ${rows}u; ++r) {`,
      `        ${target}[r] = ${modePrefix(layer.rounding)}requantize(sums[r], ${prefix}mul[r], ${prefix}shift[r], ${layer.outputZeroPoint}, ${layer.activationMin}, ${layer.activationMax});`,
      "    }");
    vectors = sums.map(row => quantize(layer, row));
    accumulatorsChecked += rows * vectors.length;
    const coefficients = rows * layer.width;
    return { index, rounding: layer.rounding, inputFeatures: layer.width, outputFeatures: rows, coefficients, nonzeros: checked.report.sparse.nonzeros,
      inputZeroPoint: layer.inputZeroPoint, outputZeroPoint: layer.outputZeroPoint, activationMin: layer.activationMin,
      activationMax: layer.activationMax, multiplicationsPerVector: selected.multiplications, additionsPerVector: selected.additions,
      requantizationsPerVector: rows };
  });
  units.push(...driver, "}", "");
  let firstMismatch: { vector: number; output: number; expected: number; actual: number } | null = null, mismatches = 0;
  for (const [v, row] of vectors.entries()) {
    for (const [r, actual] of row.entries()) {
      if (actual === expected[v][r]) continue;
      mismatches++;
      firstMismatch ??= { vector: v, output: r, expected: expected[v][r], actual };
    }
  }
  const status: "passed" | "failed" = mismatches ? "failed" : "passed";
  const report = { schemaVersion: 1, status, equivalent: status === "passed", rounding, layout, coefficientsPerVector,
    shape: { inputFeatures, outputFeatures, vectors: vectors.length, layers: layers.length }, layers: layerReports,
    verification: { reference: "javascript", scope: "packet-vectors", nativeExecuted: false, vectorsChecked: inputs.length, accumulatorsChecked,
      outputsChecked: inputs.length * outputFeatures, mismatches, firstMismatch } };
  function evaluate(input: number[]) {
    return layers.reduce((row, layer) => quantize(layer, rawSums(layer, row)), vector(input, inputFeatures, "probe input"));
  }
  function evaluateWithModes(input: number[], modes: RequantizationMode[]) {
    if (modes.length !== layers.length) throw new Error("Expected one rounding mode per layer.");
    return layers.reduce((row, layer, i) => quantize(layer, rawSums(layer, row), modes[i]), vector(input, inputFeatures, "probe input"));
  }
  return { source: units.join("\n"), verifier: checkProgram(inputs, expected), report, evaluate, evaluateWithModes };
}
