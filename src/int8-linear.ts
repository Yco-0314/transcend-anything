const int32Min = -2147483648;
const int32Max = 2147483647;
const maxInputs = 1024;
const maxOutputs = 256;
const maxVectors = 256;
const maxWeights = 65536;
const maxMacs = 2097152;

type Counterexample = { vector: number; output: number; expected: number; reference: number; dense: number; sparse: number };

function array(value: unknown, label: string, maxLength: number): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < 1 || value.length > maxLength
      || Reflect.ownKeys(value).length !== value.length + 1) {
    throw new Error(`Invalid ${label} array length or JSON members.`);
  }
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw new Error(`Invalid ${label} JSON element at index ${i}.`);
    }
  }
  return value;
}

function numbers(value: unknown, label: string, width: number, lo: number, hi: number): number[] {
  const row = array(value, label, width);
  if (row.length !== width) throw new Error(`Invalid ${label} width.`);
  for (const cell of row) {
    if (typeof cell !== "number" || !Number.isInteger(cell) || cell < lo || cell > hi) {
      throw new Error(`Invalid integer in ${label}, expected ${lo} through ${hi}.`);
    }
  }
  return row as number[];
}

function parse(value: unknown) {
  const keys = ["schemaVersion", "weights", "bias", "inputs", "expected"];
  if (value === null || typeof value !== "object" || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length !== keys.length
      || !keys.every(key => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return descriptor?.enumerable && Object.hasOwn(descriptor, "value");
      })) throw new Error("Expected an int8 linear JSON packet with schemaVersion, weights, bias, inputs and expected.");
  const packet = value as Record<string, unknown>;
  if (packet.schemaVersion !== 1) throw new Error("Unsupported int8 linear packet version.");
  const rows = array(packet.weights, "weights", maxOutputs);
  const width = array(rows[0], "weights row", maxInputs).length;
  const vectors = array(packet.inputs, "inputs", maxVectors);
  const outputs = array(packet.expected, "expected", maxVectors);
  if (outputs.length !== vectors.length) throw new Error("Each input vector requires one expected output vector.");
  const coefficients = rows.length * width;
  if (coefficients > maxWeights || coefficients * vectors.length > maxMacs) {
    throw new Error("Int8 linear coefficient or verification work limit exceeded.");
  }
  const weights = rows.map(row => numbers(row, "weights row", width, -128, 127));
  const bias = numbers(packet.bias, "bias", rows.length, int32Min, int32Max);
  const inputs = vectors.map(row => numbers(row, "input vector", width, -128, 127));
  const expected = outputs.map(row => numbers(row, "expected vector", rows.length, int32Min, int32Max));
  for (let r = 0; r < weights.length; r++) {
    let low = bias[r];
    let high = bias[r];
    for (const weight of weights[r]) {
      const a = -128 * weight;
      const b = 127 * weight;
      low += Math.min(a, b);
      high += Math.max(a, b);
    }
    // Zero is an admissible input in every column, so this interval also contains every partial sum.
    if (low < int32Min || high > int32Max) throw new Error(`Int32 accumulator overflow possible in weight row ${r}.`);
  }
  return { weights, bias, inputs, expected, width };
}

function encodeCsr(weights: number[][]) {
  const values: number[] = [];
  const columns: number[] = [];
  const offsets = [0];
  for (const row of weights) {
    for (let c = 0; c < row.length; c++) {
      if (row[c] === 0) continue;
      values.push(row[c]);
      columns.push(c);
    }
    offsets.push(values.length);
  }
  return { values, columns, offsets };
}

export function cArray(type: string, name: string, items: number[]) {
  // C11 requires at least one element, including for an empty CSR values or columns array.
  const data = items.length ? items : [0];
  const lines = [];
  for (let i = 0; i < data.length; i += 24) {
    const chunk = data.slice(i, i + 24).map(n => n === int32Min ? "INT32_MIN" : String(n));
    lines.push("    " + chunk.join(", "));
  }
  return `static const ${type} ${name}[${data.length}] = {\n${lines.join(",\n")}\n};\n`;
}

function cKernel(arrays: string[], outputs: number, loop: string) {
  return [
    "#include <stdint.h>",
    "",
    ...arrays,
    "/* Caller supplies non-overlapping input and output buffers of the declared widths. */",
    "void ta_linear(const int8_t *input, int32_t *output) {",
    `    for (uint32_t r = 0; r < ${outputs}u; ++r) {`,
    "        int32_t sum = ta_bias[r];",
    loop,
    "        output[r] = sum;",
    "    }",
    "}",
    "",
  ].join("\n");
}

export function evaluateInt8Linear(packet: unknown) {
  const { weights, bias, inputs, expected, width } = parse(packet);
  const rows = weights.length;
  const dense = weights.flat();
  const { values, columns, offsets } = encodeCsr(weights);
  const biases = cArray("int32_t", "ta_bias", bias);
  const denseC = cKernel([biases, cArray("int8_t", "ta_weights", dense)], rows,
    `        for (uint32_t c = 0; c < ${width}u; ++c) {\n` +
    `            sum += (int32_t)ta_weights[r * ${width}u + c] * (int32_t)input[c];\n        }`);
  const sparseC = cKernel([biases, cArray("uint32_t", "ta_offsets", offsets), cArray("uint16_t", "ta_columns", columns),
    cArray("int8_t", "ta_values", values)], rows,
    "        for (uint32_t k = ta_offsets[r]; k < ta_offsets[r + 1u]; ++k) {\n" +
    "            sum += (int32_t)ta_values[k] * (int32_t)input[ta_columns[k]];\n        }");

  let firstMismatch: Counterexample | null = null;
  for (let v = 0; v < inputs.length; v++) {
    const input = inputs[v];
    // The oracle scatters each input column into arbitrary precision sums using the original packet's rows.
    const reference = bias.map(BigInt);
    for (let c = 0; c < width; c++) {
      const x = BigInt(input[c]);
      for (let r = 0; r < rows; r++) reference[r] += x * BigInt(weights[r][c]);
    }
    for (let r = 0; r < rows; r++) {
      let denseResult = bias[r];
      let sparseResult = bias[r];
      for (let c = 0; c < width; c++) denseResult += dense[r * width + c] * input[c];
      for (let k = offsets[r]; k < offsets[r + 1]; k++) sparseResult += values[k] * input[columns[k]];
      const oracle = Number(reference[r]);
      if ((expected[v][r] !== oracle || denseResult !== oracle || sparseResult !== oracle) && !firstMismatch) {
        firstMismatch = { vector: v, output: r, expected: expected[v][r], reference: oracle, dense: denseResult, sparse: sparseResult };
      }
    }
  }

  const vectors = inputs.length;
  const biasBytes = rows * 4;
  const allocatedNonzeros = Math.max(1, values.length);
  const indexBytes = allocatedNonzeros * 2;
  const offsetBytes = offsets.length * 4;
  const status: "passed" | "failed" = firstMismatch ? "failed" : "passed";
  return { report: { schemaVersion: 1, status, shape: { inputFeatures: width, outputFeatures: rows, vectors },
    dense: { retainedBytes: dense.length + biasBytes, macsPerVector: dense.length, macsTotal: vectors * dense.length,
      sourceBytes: Buffer.byteLength(denseC) },
    sparse: { retainedBytes: allocatedNonzeros + indexBytes + offsetBytes + biasBytes, macsPerVector: values.length,
      macsTotal: vectors * values.length, sourceBytes: Buffer.byteLength(sparseC), nonzeros: values.length, indexBytes, offsetBytes },
    verification: { vectorsChecked: vectors, outputsChecked: vectors * rows, firstMismatch } }, denseC, sparseC };
}
