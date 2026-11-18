import { improvementExecutionIdentity } from "./improvement-identity.ts";
import { assertImprovementReleaseRunnable, ExactFeedbackConflictError, readImprovementLedger, withdrawn } from "./improvement.ts";

type Limits = { schemaVersion: 1; windowRuns: number; minRuns: number; maxFailedRuns: number; maxExecutionP95Ms: number };

function parseLimits(input: unknown): Limits {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("Improvement health requires a version 1 limits object.");
  }
  const value = input as Record<string, unknown>;
  const keys = ["schemaVersion", "windowRuns", "minRuns", "maxFailedRuns", "maxExecutionP95Ms"];
  if (Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))
      || value.schemaVersion !== 1
      || typeof value.windowRuns !== "number" || !Number.isSafeInteger(value.windowRuns) || value.windowRuns < 1 || value.windowRuns > 10_000
      || typeof value.minRuns !== "number" || !Number.isSafeInteger(value.minRuns) || value.minRuns < 1 || value.minRuns > value.windowRuns
      || typeof value.maxFailedRuns !== "number" || !Number.isSafeInteger(value.maxFailedRuns)
      || value.maxFailedRuns < 0 || value.maxFailedRuns > value.windowRuns
      || typeof value.maxExecutionP95Ms !== "number" || !Number.isFinite(value.maxExecutionP95Ms)
      || value.maxExecutionP95Ms <= 0) throw new Error("Invalid improvement health limits.");
  return value as Limits;
}

/** Summarize committed receipts for an active production object under its current evaluator. */
export async function improvementHealth(workspace: string, objectId: string, policy: unknown) {
  const limits = parseLimits(policy);
  const { id, state } = await readImprovementLedger(workspace, objectId);
  const active = state.releases.find(({ id }) => id === state.active)!;
  const reasons: string[] = [];
  if (state.profile !== "production") reasons.push("production-profile-required");
  if (withdrawn(state, active.id)) reasons.push("active-release-withdrawn");
  const runtime = await improvementExecutionIdentity();
  try {
    await assertImprovementReleaseRunnable(state, active, runtime);
  } catch (error) {
    reasons.push(error instanceof ExactFeedbackConflictError ? "conflicting-feedback" : "execution-requalification-required");
  }

  const runs = state.runs.filter((run) => run.releaseId === active.id
    && run.runtime === runtime.runtime && run.evaluator === runtime.evaluator).slice(-limits.windowRuns);
  const failed = runs.filter(({ baseline, candidate }) => baseline.status === "failed" || candidate?.status === "failed").length;
  const latencies = runs.map(({ baseline, candidate }) => baseline.elapsedMs + (candidate?.elapsedMs ?? 0)).sort((a, b) => a - b);
  const p95 = latencies.at(Math.ceil(0.95 * latencies.length) - 1) ?? null;
  if (runs.length < limits.minRuns) reasons.push("insufficient-receipts");
  if (failed > limits.maxFailedRuns) reasons.push("failed-run-budget");
  if (p95 !== null && p95 > limits.maxExecutionP95Ms) reasons.push("execution-latency-budget");
  return { schemaVersion: 1, objectId, ledgerId: id, releaseId: active.id, status: reasons.length ? "blocked" as const : "ready" as const,
    reasons, limits, runs: { observed: runs.length, failed, withCandidate: runs.filter(({ candidate }) => candidate !== undefined).length,
      executionP95Ms: p95 } };
}
