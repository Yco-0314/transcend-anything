import { isDeepStrictEqual } from "node:util";
import { previewRecordLinkage, type RecordLinkagePolicy } from "./record-linkage.ts";

type ReviewedExample = { input: unknown; expected?: unknown; output?: unknown };
export const linkageMethod = "corrected-record-linkage-keys-v1";
export type LinkagePlanning = { reviewedOutputs: number; keyProbes: number; consistencyChecks: number };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withKeys(policy: RecordLinkagePolicy, enabled: Set<string>): RecordLinkagePolicy {
  return { ...policy, enabledKeys: policy.keys.map(key => key.record).filter(name => enabled.has(name)) };
}

/** A reviewed result can authorize or retire a declared key. It cannot invent a field mapping. */
export function proposeLinkageKeys(policy: RecordLinkagePolicy, examples: readonly ReviewedExample[]) {
  const current = new Set(policy.enabledKeys);
  const enabled = new Set(current);
  const returned = examples.flatMap(({ input, expected, output }) =>
    record(input) && record(input.record) && record(output) && output.status === "returned" && expected !== undefined
      ? [{ input, row: input.record, expected, before: output.output }] : []);
  const planning: LinkagePlanning = { reviewedOutputs: returned.length, keyProbes: 0, consistencyChecks: 0 };
  for (const { input, row, expected, before } of returned) {
    if (isDeepStrictEqual(before, expected)) continue;
    const present = policy.keys.filter(({ record: name }) =>
      Object.hasOwn(row, name) && row[name] !== null && row[name] !== "");
    if (present.length !== 1) continue;
    const name = present[0].record;
    const trial = new Set(current);
    if (current.has(name)) trial.delete(name);
    else trial.add(name);
    planning.keyProbes++;
    if (!isDeepStrictEqual(previewRecordLinkage(withKeys(policy, trial), input), expected)) continue;
    if (current.has(name)) enabled.delete(name);
    else enabled.add(name);
  }
  if (isDeepStrictEqual(enabled, current)) return { candidates: [], planning };
  const candidate = withKeys(policy, enabled);
  for (const { input, expected, before } of returned) {
    planning.consistencyChecks++;
    const after = previewRecordLinkage(candidate, input);
    if (!isDeepStrictEqual(after, before) && !isDeepStrictEqual(after, expected)) return { candidates: [], planning };
  }
  return { candidates: [candidate], planning };
}

export function validateLinkageSearch(search: unknown, domain: unknown, runs: unknown, archivedFailure = false) {
  if (!record(search) || (search.method !== linkageMethod && !Object.hasOwn(search, "linkage"))) return;
  const cost = search.linkage;
  const count = (value: unknown, limit: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= limit;
  if (domain !== "record-linkage" || search.method !== linkageMethod || !Array.isArray(runs) || runs.length > 100
      || runs.some(id => typeof id !== "string" || !id.length) || new Set(runs).size !== runs.length
      || !count(search.budget, 10) || search.budget === 0
      || !record(cost) || Object.keys(cost).length !== 3 || !count(cost.reviewedOutputs, runs.length)
      || !count(cost.keyProbes, Number(cost.reviewedOutputs)) || !count(cost.consistencyChecks, Number(cost.reviewedOutputs))
      || !Array.isArray(search.attempts) || search.attempts.length > 1) throw new Error("Invalid record linkage search evidence.");
  if (archivedFailure && (search.status !== "no-candidate" || typeof search.id !== "string" || !search.id
      || typeof search.parent !== "string" || !search.parent)) throw new Error("Invalid record linkage search lineage.");
  for (const attempt of search.attempts) {
    if (cost.keyProbes === 0 || cost.consistencyChecks !== cost.reviewedOutputs || !record(attempt)
        || typeof attempt.artifactSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(attempt.artifactSha256)
        || typeof attempt.valid !== "boolean" || typeof attempt.elapsedMs !== "number"
        || !Number.isFinite(attempt.elapsedMs) || attempt.elapsedMs < 0 || !count(attempt.casesPassed, runs.length)
        || ((!attempt.valid || archivedFailure) && attempt.casesPassed !== 0)) throw new Error("Invalid record linkage attempt.");
  }
}
