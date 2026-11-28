import { digest, distinct, fields, integer, label, list } from "./probe-input.ts";

type Row = { input: string; output: string };
type Spec = { inputs: string[]; outputs: string[]; budget: number; observations: Row[]; targetSha256: string };
type Source = { index: number; flipped: boolean };
type Rule = { input: string | null; inverted: boolean };

function names(value: unknown, field: string) {
  const ids = list(value, 1, 256, field).map(id => label(id, field));
  distinct(ids, field);
  return ids;
}

function bits(value: unknown, width: number) {
  if (typeof value !== "string" || value.length !== width || /[^01]/u.test(value)) throw new Error("Invalid binary field row or width.");
  return value;
}

function rows(value: unknown, inputWidth: number, outputWidth: number, min: number, max: number) {
  return list(value, min, max, "observations").map(value => {
    const row = fields(value, ["input","output"]);
    return { input: bits(row.input, inputWidth), output: bits(row.output, outputWidth) };
  });
}

function specOf(value: unknown): Spec {
  const s = fields(value, ["schemaVersion","targetSha256","inputs","outputs","budget","observations"]);
  if (s.schemaVersion !== 1) throw new Error("Unsupported field mapping version.");
  const inputs = names(s.inputs, "inputs"), outputs = names(s.outputs, "outputs");
  const budget = integer(s.budget, 0, 4096, "acquisition budget");
  return { inputs, outputs, budget, targetSha256: digest(s.targetSha256),
    observations: rows(s.observations, inputs.length, outputs.length, 0, budget) };
}

// Opposite signatures have the same possible source coordinates. Orient the first
// observed bit to zero so the two polarities share one group and one query design.
function orientation(signature: string) {
  const flipped = signature.startsWith("1");
  return { flipped, key: flipped ? signature.replace(/[01]/gu, x => x === "1" ? "0" : "1") : signature };
}

function fit(spec: Spec) {
  const { inputs, outputs, observations, budget } = spec;
  const groups = new Map<string, Source[]>();
  // The constant-zero source gets the first code, zero, in its group.
  for (let index = -1; index < inputs.length; index++) {
    const signature = index < 0 ? "0".repeat(observations.length) : observations.map(row => row.input[index]).join("");
    const { key, flipped } = orientation(signature);
    const group = groups.get(key);
    const source = { index, flipped };
    if (group) group.push(source);
    else groups.set(key, [source]);
  }
  const used = new Set<string>();
  const answers = outputs.map((output, at) => {
    const { key, flipped } = orientation(observations.map(row => row.output[at]).join(""));
    const candidates = groups.get(key) ?? [];
    used.add(key);
    const candidateCount = candidates.length * (observations.length ? 1 : 2);
    let rule: Rule | null = null;
    if (candidateCount === 1) {
      const source = candidates[0];
      rule = { input: source.index < 0 ? null : inputs[source.index], inverted: source.flipped !== flipped };
    }
    return { output, candidateCount, rule };
  });
  const spent = observations.length;
  const available = budget - spent;
  const common = { targetSha256: spec.targetSha256, spent, available, outputs: answers };
  if (answers.some(row => row.candidateCount === 0)) {
    return { ...common, status: "inconsistent", requiredQueries: null, guaranteedWithinBudget: false, queries: [] as string[] };
  }
  const largest = Math.max(...answers.map(row => row.candidateCount));
  const requiredQueries = Math.ceil(Math.log2(largest));
  const queries: string[] = [];
  if (spent === 0) queries.push("0".repeat(inputs.length));
  const codeWidth = requiredQueries - queries.length;
  for (let bit = 0; bit < codeWidth; bit++) {
    const vector = Array<string>(inputs.length).fill("0");
    for (const key of used) {
      const group = groups.get(key)!;
      // Within each compatible group, the code for the input (after orienting its
      // history) is its rank. Distinct ranks differ in at least one bit.
      group.forEach(({index, flipped}, rank) => {
        if (index >= 0) vector[index] = String(((rank >> bit) & 1) ^ Number(flipped));
      });
    }
    queries.push(vector.join(""));
  }
  const status = !requiredQueries ? "identified" : !available ? "budget-exhausted" : "observations-needed";
  return { ...common, status, requiredQueries, guaranteedWithinBudget: requiredQueries <= available, queries: queries.slice(0,available) };
}

export function fitFieldMap(value: unknown) {
  return fit(specOf(value));
}

export function fieldMapPredictor(inputs: string[], rules: Rule[]) {
  const positions = rules.map(rule => rule.input === null ? -1 : inputs.indexOf(rule.input));
  return (input: string) => rules.map(({inverted}, at) =>
    (input[positions[at]] === "1") !== inverted ? "1" : "0").join("");
}

export function auditFieldMap(value: unknown, checks: unknown) {
  const spec = specOf(value);
  const model = fit(spec);
  if (model.status !== "identified") throw new Error("Field mapping requires an identified plan for audit.");
  const c = fields(checks, ["schemaVersion","targetSha256","observations"]);
  if (c.schemaVersion !== 1 || c.targetSha256 !== spec.targetSha256) throw new Error("Field audit version or target identity differs.");
  const checkRows = rows(c.observations, spec.inputs.length, spec.outputs.length, 1, 8192);
  const seen = new Set(spec.observations.map(row => row.input));
  const predict = fieldMapPredictor(spec.inputs, model.outputs.map(({rule}) => rule!));
  let matching = 0, firstMismatch: { input: string; expected: string; observed: string; fields: string[] } | null = null;
  for (const row of checkRows) {
    if (seen.has(row.input)) throw new Error("Independent field checks must be distinct and cannot overlap acquisition inputs.");
    seen.add(row.input);
    const expected = predict(row.input);
    if (expected === row.output) matching++;
    else if (!firstMismatch) firstMismatch = { input: row.input, expected, observed: row.output,
      fields: spec.outputs.filter((_, at) => expected[at] !== row.output[at]) };
  }
  return { targetSha256: spec.targetSha256, status: matching === checkRows.length ? "confirmed-on-checks" : "refuted",
    checked: checkRows.length, matching, firstMismatch };
}
