import type { compileInt8Network } from "./int8-network.ts";
import type { RequantizationMode } from "./int8-requantization.ts";

type Program = ReturnType<typeof compileInt8Network>;
export const networkProbeBudget = 2097152;
const profileLimit = 64;

export function* networkProbes(width: number) {
  for (let x = -128; x <= 127; x++) yield Array<number>(width).fill(x);
  if (width === 1) return;
  for (let c = 0; c < width; c++) {
    for (const x of [-128, 127]) {
      const v = Array<number>(width).fill(0);
      v[c] = x;
      yield v;
    }
  }
}

export function compareNetworkProfiles(seed: Program, layers: Record<string, unknown>[], inputs: number[][], expected: number[][]) {
  const unknown = layers.filter(l => l.rounding === undefined).length;
  const total = 2 ** unknown;
  const perProfile = inputs.length * seed.report.coefficientsPerVector;
  if (total > profileLimit || total * perProfile > networkProbeBudget) {
    return { report: { total, tested: 0, survivors: null, assessments: [], limit: profileLimit },
      basis: "needs-layer-observations", status: "ambiguous" as const, chosen: null, probe: null };
  }

  const assessments = Array.from({length:total}, (_, mask) => {
    let bit = 1;
    const modes = layers.map(l => {
      if (l.rounding !== undefined) return l.rounding as RequantizationMode;
      const mode: RequantizationMode = (mask & bit) === 0 ? "single-rounding" : "double-rounding";
      bit *= 2;
      return mode;
    });
    let mismatches = 0, firstMismatch: {vector:number; output:number; expected:number; actual:number} | null = null;
    for (const [v, input] of inputs.entries()) {
      const actual = seed.evaluateWithModes(input, modes);
      for (const [r, value] of actual.entries()) {
        if (value === expected[v][r]) continue;
        mismatches++;
        firstMismatch ??= { vector:v, output:r, expected:expected[v][r], actual:value };
      }
    }
    return { modes, mismatches, firstMismatch };
  });
  const compatible = assessments.filter(a => a.mismatches === 0);
  const report = { total, tested:total, survivors:compatible.length, assessments, limit:profileLimit };
  if (compatible.length === 0) return { report, basis:"inconsistent-reference", status:"failed" as const, chosen:null, probe:null };
  const first = compatible[0].modes;
  if (compatible.length === 1) return { report, basis:"matching-profile", status:"passed" as const, chosen:first, probe:null };

  const width = seed.report.shape.inputFeatures;
  const cap = Math.floor(networkProbeBudget / (compatible.length * seed.report.coefficientsPerVector));
  let tested = 0;
  for (const input of networkProbes(width)) {
    if (tested === cap) break;
    tested++;
    const output = seed.evaluateWithModes(input, first);
    for (const {modes} of compatible.slice(1)) {
      const other = seed.evaluateWithModes(input, modes);
      if (output.some((x, i) => x !== other[i])) {
        return { report, basis:"more-evidence-needed", status:"ambiguous" as const, chosen:null,
          probe:{tested, exhaustive:width === 1 && tested === 256, witness:{input, choices:[{modes:first, output}, {modes, output:other}]}} };
      }
    }
  }
  const exhaustive = width === 1 && tested === 256;
  return { report, basis:exhaustive ? "equivalent-profiles-on-scalar-domain" : "more-evidence-needed",
    status:exhaustive ? "passed" as const : "ambiguous" as const, chosen:exhaustive ? first : null,
    probe:{tested, exhaustive, witness:null} };
}
