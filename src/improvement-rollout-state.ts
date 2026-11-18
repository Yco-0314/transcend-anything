import { improvementCohorts, improvementLineage, validExecutionIdentity, type CohortInput, type ExecutionIdentity } from "./improvement-identity.ts";
import type { Ledger } from "./improvement.ts";

export const maxShadowAttempts = 128;
export const shadowRequestId = /^[a-zA-Z0-9][a-zA-Z0-9:_.-]{0,127}$/u;

type Policy = {
  schemaVersion: 1;
  minRuns: number;
  maxFailedRuns: number;
  maxElapsedP95Ms: number;
  maxAgeMs: number;
};

export type ShadowAttempt = {
  id: string;
  requestId: string;
  startedAt: number;
  outcome?: { status: "returned" | "failed"; runId: string | null; elapsedMs: number };
};

export type Rollout = {
  id: string;
  trialId: string;
  parent: string;
  execution: ExecutionIdentity;
  startedAt: number;
  policy: Policy;
  pausedAt?: number;
  attempts: ShadowAttempt[];
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid improvement rollout data.");
  return value as Record<string, unknown>;
}

function integer(value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function elapsed(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function parseRolloutPolicy(input: unknown): Policy {
  const value = object(input);
  if (Object.keys(value).length !== 5 || value.schemaVersion !== 1
      || !integer(value.minRuns, 1, maxShadowAttempts)
      || !integer(value.maxFailedRuns, 0, maxShadowAttempts - Number(value.minRuns))
      || !elapsed(value.maxElapsedP95Ms) || value.maxElapsedP95Ms === 0
      || !integer(value.maxAgeMs, 1, 31 * 86_400_000)) {
    throw new Error("Invalid improvement rollout policy.");
  }
  return value as Policy;
}

export function shadowRunRequest(attempt: ShadowAttempt) {
  return "rollout:" + attempt.id;
}

export function validateRollouts(value: unknown, state: Pick<Ledger, "releases" | "trials" | "runs">) {
  const history = value === undefined ? [] : value;
  if (!Array.isArray(history)) throw new Error("Invalid improvement rollout history.");
  if (value === undefined && !state.releases.some(({ rolloutId }) => rolloutId !== undefined)) return;
  const trialById = new Map(state.trials.map((trial) => [trial.id, trial]));
  const runById = new Map(state.runs.map((run) => [run.id, run]));
  const rolloutById = new Map<unknown, Record<string, unknown>>();
  const attemptIds = new Set<unknown>();
  for (const entry of history) {
    const rollout = object(entry);
    const trial = trialById.get(String(rollout.trialId));
    if (typeof rollout.id !== "string" || rolloutById.has(rollout.id)
        || !trial || trial.parent !== rollout.parent || !validExecutionIdentity(rollout.execution)
        || trial.evaluator !== rollout.execution.evaluator || trial.runtime !== rollout.execution.runtime
        || !integer(rollout.startedAt, 0) || (rollout.pausedAt !== undefined && !integer(rollout.pausedAt, Number(rollout.startedAt)))
        || !Array.isArray(rollout.attempts) || rollout.attempts.length > maxShadowAttempts) {
      throw new Error("Invalid archived improvement rollout.");
    }
    parseRolloutPolicy(rollout.policy);
    rolloutById.set(rollout.id, rollout);
    const requests = new Set<string>();
    for (const item of rollout.attempts) {
      const attempt = object(item);
      if (typeof attempt.id !== "string" || attemptIds.has(attempt.id) || typeof attempt.requestId !== "string"
          || !shadowRequestId.test(attempt.requestId) || requests.has(attempt.requestId)
          || !integer(attempt.startedAt, Number(rollout.startedAt))) throw new Error("Invalid archived shadow attempt.");
      attemptIds.add(attempt.id);
      requests.add(attempt.requestId);
      if (attempt.outcome === undefined) continue;
      const outcome = object(attempt.outcome);
      const run = runById.get(String(outcome.runId));
      if (!elapsed(outcome.elapsedMs) || (outcome.status !== "returned" && outcome.status !== "failed")
          || (outcome.runId === null ? outcome.status !== "failed"
            : typeof outcome.runId !== "string" || !run || run.trialId !== trial.id
              || run.runtime !== trial.runtime || run.evaluator !== trial.evaluator
              || run.requestId !== shadowRunRequest(attempt as ShadowAttempt)
              || (run.baseline.status === "returned" && run.candidate?.status === "returned") !== (outcome.status === "returned"))) {
        throw new Error("Invalid archived shadow result.");
      }
    }
  }
  for (const release of state.releases) {
    if (release.rolloutId === undefined) continue;
    const rollout = rolloutById.get(release.rolloutId);
    if (!rollout || rollout.trialId !== release.trialId || rollout.parent !== release.parent || rollout.pausedAt !== undefined) {
      throw new Error("Invalid improvement release rollout binding.");
    }
  }
}

export function pausePendingRollout(state: Ledger) {
  const latest = state.rollouts?.at(-1);
  if (latest && latest.pausedAt === undefined && !state.releases.some(({ rolloutId }) => rolloutId === latest.id)) {
    latest.pausedAt = Math.max(Date.now(), latest.startedAt);
  }
}

export function rolloutHealth(state: Ledger, rollout: Rollout, execution: ExecutionIdentity) {
  const activated = state.releases.find(({ rolloutId }) => rolloutId === rollout.id);
  const phase = activated ? "activated" : rollout.pausedAt !== undefined ? "paused" : "shadow";
  const reasons: string[] = [];
  const runs = new Map(state.runs.map((run) => [run.id, run]));
  const cohorts: Ledger["runs"] = [];
  const trial = state.trials.find(({ id }) => id === rollout.trialId)!;
  const line = state.domain === "record-linkage" ? improvementLineage(state, state.releases.find(({ id }) => id === rollout.parent)!) : [];
  const source = improvementCohorts(state.domain, [...line.map(release => release.artifact), trial.artifact]);
  const reserved: CohortInput[] = [];
  if (line.length) {
    reserved.push(...state.cases);
    const ids = new Set([...trial.developmentRuns, ...line.flatMap(release => release.qualificationRuns ?? [])]);
    for (const id of ids) reserved.push(runs.get(id)!);
  }
  const latencies: number[] = [];
  let pending = 0;
  let failed = 0;
  let succeeded = 0;
  for (const attempt of rollout.attempts) {
    const outcome = attempt.outcome;
    if (!outcome) {
      pending++;
      continue;
    }
    latencies.push(outcome.elapsedMs);
    if (outcome.status === "failed") {
      failed++;
      continue;
    }
    succeeded++;
    const run = runs.get(outcome.runId!)!;
    if (source.identified(run) && !reserved.some(entry => source.overlap(entry, run))
        && !cohorts.some(entry => source.overlap(entry, run))) cohorts.push(run);
  }
  latencies.sort((a, b) => a - b);
  const elapsedP95Ms = latencies.at(Math.ceil(0.95 * latencies.length) - 1) ?? null;
  if (phase === "paused") reasons.push("paused-rollout");
  if (phase === "shadow") {
    if (state.active !== rollout.parent || state.invalidatedTrials?.includes(rollout.trialId)
        || rollout.execution.evaluator !== execution.evaluator || rollout.execution.runtime !== execution.runtime) {
      reasons.push("stale-rollout");
    }
    const age = Date.now() - rollout.startedAt;
    if (age < 0 || age > rollout.policy.maxAgeMs) reasons.push("expired-rollout");
    if (cohorts.length < rollout.policy.minRuns) reasons.push("insufficient-shadow-runs");
    if (pending) reasons.push("unresolved-shadow-attempt");
    if (failed > rollout.policy.maxFailedRuns) reasons.push("shadow-failure-budget");
    if (elapsedP95Ms !== null && elapsedP95Ms > rollout.policy.maxElapsedP95Ms) reasons.push("shadow-latency-budget");
  }
  return { schemaVersion: 1, objectId: state.objectId, rolloutId: rollout.id, trialId: rollout.trialId,
    parent: rollout.parent, phase, status: reasons.length ? "blocked" as const : "ready" as const, reasons,
    attempts: { pending, failed, succeeded, distinctSucceeded: cohorts.length, elapsedP95Ms },
    ...(activated ? { releaseId: activated.id, active: state.active === activated.id } : {}) };
}
