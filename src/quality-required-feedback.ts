import { isDeepStrictEqual } from "node:util";
import { evaluateImprovement, validateImprovementArtifact, type DataQualityArtifactV1 } from "./improvement-domains.ts";
import { inputIdentity } from "./improvement-identity.ts";

export const requiredFeedbackMethod = "corrected-required-fields-v1";
export type RequiredFeedbackPlanning = {
  declaredChecks: number;
  reviewedInputs: number;
  fieldInspections: number;
  candidateExecutions: number;
  proposed: number;
  cpuMicros: number;
};

type Example = { input: unknown; expected?: unknown };
type RequiredCheck = { id: string; field: string; kind: "required" };
type QualityResult = { valid: boolean; failures: string[] };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function qualityResult(value: unknown): value is QualityResult {
  return record(value) && Object.keys(value).length === 2 && typeof value.valid === "boolean"
    && Array.isArray(value.failures) && value.failures.length <= 128
    && value.failures.every(id => typeof id === "string")
    && new Set(value.failures).size === value.failures.length && value.valid === (value.failures.length === 0);
}

export function validateRequiredFeedbackPlanning(value: unknown, attempts: number) {
  const count = (n: unknown, max: number) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= max;
  if (!record(value) || Object.keys(value).length !== 6 || !count(value.declaredChecks, 128) || !value.declaredChecks
      || !count(value.reviewedInputs, 100) || !count(value.fieldInspections, Number(value.reviewedInputs) * Number(value.declaredChecks))
      || !count(value.candidateExecutions, Number(value.reviewedInputs)) || !count(value.proposed, 1)
      || !count(value.cpuMicros, Number.MAX_SAFE_INTEGER) || value.proposed !== attempts
      || (attempts === 1 && (!value.reviewedInputs || value.candidateExecutions !== value.reviewedInputs
        || value.fieldInspections !== Number(value.reviewedInputs) * Number(value.declaredChecks)))) {
    throw new Error("Invalid required-field planning evidence.");
  }
}

/** Infer only the declared check IDs whose own fields have a missing-value witness. */
export async function proposeRequiredFeedback(active: DataQualityArtifactV1, allowlist: unknown,
  corrections: readonly Example[], budget: number) {
  const started = process.cpuUsage();
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 10 || corrections.length > 100) {
    throw new Error("Required-field feedback allows 1–10 candidates and at most 100 review records.");
  }
  validateImprovementArtifact("data-quality", active);
  validateImprovementArtifact("data-quality", allowlist);
  const declarations = (allowlist as DataQualityArtifactV1).checks;
  const byId = new Map(active.checks.map(check => [check.id, check]));
  const allowed: RequiredCheck[] = [];
  for (const check of declarations) {
    const existing = byId.get(check.id);
    if (check.kind !== "required" || (existing && !isDeepStrictEqual(existing, check))) {
      throw new Error("Each allowlisted check must be required and must agree with any existing check of that ID.");
    }
    allowed.push(check);
  }
  const planning: RequiredFeedbackPlanning = { declaredChecks: allowed.length, reviewedInputs: 0,
    fieldInspections: 0, candidateExecutions: 0, proposed: 0, cpuMicros: 0 };
  function finish(candidate?: DataQualityArtifactV1) {
    const cpu = process.cpuUsage(started);
    planning.cpuMicros = cpu.user + cpu.system;
    planning.proposed = candidate ? 1 : 0;
    return { candidates: candidate ? [candidate] : [], planning };
  }

  const reviewed = new Map<string, { input: Record<string, unknown>; expected: QualityResult }>();
  for (const { input, expected } of corrections) {
    if (expected === undefined) continue;
    if (!record(input) || !qualityResult(expected)) return finish();
    const key = inputIdentity(input);
    const previous = reviewed.get(key);
    if (previous && !isDeepStrictEqual(previous.expected, expected)) return finish();
    reviewed.set(key, { input, expected });
    planning.reviewedInputs = reviewed.size;
  }

  const required = new Map<string, boolean>();
  for (const { input, expected } of reviewed.values()) {
    const failures = new Set(expected.failures);
    for (const check of allowed) {
      planning.fieldInspections++;
      const missing = !Object.hasOwn(input, check.field) || input[check.field] === null;
      if (!missing) continue;
      const enabled = failures.has(check.id);
      if (required.has(check.id) && required.get(check.id) !== enabled) return finish();
      required.set(check.id, enabled);
    }
  }
  const checks = active.checks.filter(check => required.get(check.id) !== false);
  const additions = allowed.filter(check => required.get(check.id) === true && !byId.has(check.id));
  if (!additions.length && checks.length === active.checks.length) return finish();
  checks.push(...additions);
  if (!checks.length || checks.length > 128) return finish();
  const candidate: DataQualityArtifactV1 = { schemaVersion: 1, checks };
  try {
    validateImprovementArtifact("data-quality", candidate);
  } catch {
    // A valid base and a valid allowlist can exceed the domain size limit when combined.
    return finish();
  }
  const cases = Array.from(reviewed, ([id, example]) => ({ id, ...example }));
  const result = await evaluateImprovement("data-quality", candidate, cases);
  planning.candidateExecutions = result.checks.length;
  return finish(result.checks.every(item => item.passed) ? candidate : undefined);
}
