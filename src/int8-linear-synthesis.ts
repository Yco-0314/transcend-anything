type Term = { column: number; weight: number };
type Position = { row: number; left: number };
type Pair = { left: Term; right: Term; order: number; positions: Position[] };

function nonzeroRows(weights: number[][]): Term[][] {
  return weights.map(row => {
    const terms: Term[] = [];
    for (let column = 0; column < row.length; column++) {
      if (row[column] !== 0) terms.push({ column, weight: row[column] });
    }
    return terms;
  });
}

function findSharedPairs(rows: Term[][]) {
  const candidates = new Map<string, Pair>();
  let pairOccurrences = 0;
  for (const [row, terms] of rows.entries()) {
    for (let left = 0; left + 1 < terms.length; left++) {
      const a = terms[left], b = terms[left + 1];
      const key = [a.column, a.weight, b.column, b.weight].join(",");
      let pair = candidates.get(key);
      if (!pair) {
        pair = { left: a, right: b, order: candidates.size, positions: [] };
        candidates.set(key, pair);
      }
      pair.positions.push({ row, left });
      pairOccurrences++;
    }
  }

  const ranking = [...candidates.values()].filter(p => p.positions.length >= 2)
    .sort((a, b) => b.positions.length - a.positions.length || a.order - b.order);
  // Zero denotes an ordinary term. A positive marker starts a shared pair, and -1 ends it.
  const markers = rows.map(row => new Int32Array(row.length));
  const definitions: Pair[] = [];
  let sharedUses = 0;
  for (const pair of ranking) {
    const available = pair.positions.filter(({ row, left }) => markers[row][left] === 0 && markers[row][left + 1] === 0);
    // Each ordered column pair occurs at most once in a row.
    if (available.length < 2) continue;
    definitions.push(pair);
    for (const { row, left } of available) {
      markers[row][left] = definitions.length;
      markers[row][left + 1] = -1;
    }
    sharedUses += available.length;
  }
  return { definitions, markers, sharedUses, pairOccurrences, distinctPairs: candidates.size };
}

function product(term: Term) {
  return "((int32_t)input[" + term.column + "] * " + term.weight + ")";
}

function biasLiteral(bias: number) {
  if (bias === -2147483648) return "INT32_MIN";
  if (bias === 2147483647) return "INT32_MAX";
  return String(bias);
}

function emit(rows: Term[][], bias: number[], definitions: Pair[], markers?: Int32Array[]) {
  const lines = ["#include <stdint.h>", "", "void ta_linear(const int8_t *restrict input, int32_t *restrict output) {"];
  if (rows.every(row => row.length === 0)) lines.push("    (void)input;");
  let multiplications = 0, additions = 0;
  // Two int8 products have magnitude at most 32768. The evaluator has already proved every
  // bias-inclusive subset stays in int32: omitted columns can independently take the value zero.
  for (const [index, pair] of definitions.entries()) {
    lines.push("    const int32_t pair_" + (index + 1) + " = " + product(pair.left) + " + " + product(pair.right) + ";");
    multiplications += 2;
    additions++;
  }
  lines.push("    int32_t sum;");
  for (const [row, terms] of rows.entries()) {
    lines.push("    sum = " + biasLiteral(bias[row]) + ";");
    for (const [index, term] of terms.entries()) {
      const marker = markers?.[row][index] ?? 0;
      if (marker === -1) continue;
      if (marker === 0) multiplications++;
      additions++;
      lines.push("    sum += " + (marker ? "pair_" + marker : product(term)) + ";");
    }
    lines.push("    output[" + row + "] = sum;");
  }
  lines.push("}", "");
  return { source: lines.join("\n"), counts: { multiplications, additions } };
}

/** Requires matrices accepted by the int8 linear evaluator. Generated kernels require disjoint input and output buffers. */
export function synthesizeInt8Kernels(weights: number[][], bias: number[]) {
  const rows = nonzeroRows(weights);
  const { definitions, markers, sharedUses, pairOccurrences, distinctPairs } = findSharedPairs(rows);
  const direct = emit(rows, bias, []);
  const factored = definitions.length ? emit(rows, bias, definitions, markers) : direct;
  return { directC: direct.source, factoredC: factored.source,
    report: { algorithm: "adjacent-pairs-v1", rows: rows.length, columns: weights[0].length,
      nonzeroTerms: direct.counts.multiplications, pairOccurrences, distinctPairs,
      sharedDefinitions: definitions.length, sharedUses, sharedReuses: sharedUses - definitions.length,
      direct: direct.counts, factored: factored.counts } };
}
