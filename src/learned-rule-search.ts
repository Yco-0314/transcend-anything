import type { History, Spec } from "./learned-rule-input.ts";

export type Rule = { kind: "baseline" } | { kind: "threshold"; feature: string; operator: "<=" | ">="; cutoff: number };
type Counts = { switched: number; knownPairs: number; lowerNetCorrect: number; worstRegressions: number; unknownCost: number; delta: bigint };
const empty = (): Counts => ({ switched: 0, knownPairs: 0, lowerNetCorrect: 0, worstRegressions: 0, unknownCost: 0, delta: 0n });
function add(c: Counts, row: History) {
  const b = row.baseline, a = row.alternative;
  c.switched++;
  c.knownPairs += Number(a.passed !== null && b.passed !== null);
  // Verdicts belong to separate methods, with no assumed correlation between missing values.
  c.lowerNetCorrect += Number(a.passed === true) - Number(b.passed !== false);
  c.worstRegressions += Number(a.passed !== true && b.passed !== false);
  if (a.cost === null || b.cost === null) c.unknownCost++;
  else c.delta += BigInt(a.cost) - BigInt(b.cost);
}
type Candidate = Counts & { feature: number; operator: "<=" | ">="; cutoff: number };
function preferred(c: Candidate, old: Candidate) {
  if (c.lowerNetCorrect !== old.lowerNetCorrect) return c.lowerNetCorrect > old.lowerNetCorrect;
  const measured = c.unknownCost === 0, oldMeasured = old.unknownCost === 0;
  if (measured !== oldMeasured) return measured;
  if (measured && c.delta !== old.delta) return c.delta < old.delta;
  if (c.switched !== old.switched) return c.switched < old.switched;
  if (c.feature !== old.feature) return c.feature < old.feature;
  if (c.operator !== old.operator) return c.operator === "<=";
  return c.cutoff < old.cutoff;
}
export function learnRule(spec: Spec, rows: History[]) {
  let best: Candidate;
  for (const [feature, name] of spec.features.entries()) {
    const indices = rows.map((r, i) => ({ value: r.features[name], i })).filter(r => r.value !== null).sort((a, b) => a.value - b.value);
    for (const operator of ["<=", ">="] as const) {
      const c = empty();
      const step = operator === "<=" ? 1 : -1;
      for (let p = step === 1 ? 0 : indices.length - 1; p >= 0 && p < indices.length; p += step) {
        const { value, i } = indices[p];
        add(c, rows[i]);
        if (indices[p + step]?.value === value) continue;
        if (c.knownPairs < spec.minSupport || c.worstRegressions > spec.maxRegressions || c.lowerNetCorrect < 0) continue;
        if (c.lowerNetCorrect === 0 && (c.unknownCost || c.delta >= 0n)) continue;
        const check = { ...c, feature, operator, cutoff: value };
        if (!best || preferred(check, best)) best = check;
      }
    }
  }
  const c = best ?? empty();
  const rule: Rule = best ? { kind: "threshold", feature: spec.features[best.feature], operator: best.operator, cutoff: best.cutoff } : { kind: "baseline" };
  return { rule, evidence: { criterion: best ? (c.lowerNetCorrect ? "correctness" : "cost") : "baseline", switched: c.switched,
    knownPairs: c.knownPairs, lowerNetCorrect: c.lowerNetCorrect, worstRegressions: c.worstRegressions, costDelta: c.unknownCost ? null : c.delta.toString() } };
}
