import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  eligibleImprovementTrial, readImprovementJson, readImprovementLedger, runImprovement,
} from "./improvement.ts";
import { improvementExecutionIdentity } from "./improvement-identity.ts";
import { writeImprovementStore } from "./improvement-store.ts";
import {
  maxShadowAttempts, parseRolloutPolicy, rolloutHealth, shadowRequestId, shadowRunRequest, type Rollout, type ShadowAttempt,
} from "./improvement-rollout-state.ts";

export async function stageImprovement(workspace: string, objectId: string, trialId: string, limits: unknown) {
  const policy = parseRolloutPolicy(limits);
  const { id, state } = await readImprovementLedger(workspace, objectId);
  if (state.profile !== "production") throw new Error("An improvement rollout requires the production profile.");
  const execution = await improvementExecutionIdentity();
  const { trial } = await eligibleImprovementTrial(state, trialId, execution);
  const latest = state.rollouts?.at(-1);
  if (latest) {
    const health = rolloutHealth(state, latest, execution);
    if (health.phase === "shadow" && !health.reasons.includes("stale-rollout") && !health.reasons.includes("expired-rollout")) {
      throw new Error("Pause the current improvement rollout before opening a new one.");
    }
  }
  const rollout: Rollout = { id: randomUUID(), trialId, parent: trial.parent, execution, policy, startedAt: Date.now(), attempts: [] };
  (state.rollouts ??= []).push(rollout);
  await writeImprovementStore(workspace, objectId, state, id);
  // Staging succeeded even though no shadow samples have been recorded yet.
  return { objectId, rolloutId: rollout.id, trialId, parent: rollout.parent, phase: "shadow" };
}

export async function improvementRolloutStatus(workspace: string, objectId: string) {
  const { id, state } = await readImprovementLedger(workspace, objectId);
  const rollout = state.rollouts?.at(-1);
  if (!rollout) throw new Error("This improvement object has no staged rollout.");
  return { ledgerId: id, ...rolloutHealth(state, rollout, await improvementExecutionIdentity()) };
}

export async function pauseImprovementRollout(workspace: string, objectId: string, rolloutId: string) {
  const { id, state } = await readImprovementLedger(workspace, objectId);
  const rollout = state.rollouts?.at(-1);
  if (!rollout || rollout.id !== rolloutId) throw new Error("The improvement rollout is not current.");
  if (state.releases.some((release) => release.rolloutId === rolloutId)) {
    throw new Error("Use improvement-rollback to switch an activated release.");
  }
  if (rollout.pausedAt === undefined) {
    rollout.pausedAt = Math.max(Date.now(), rollout.startedAt);
    await writeImprovementStore(workspace, objectId, state, id);
  }
  return { objectId, rolloutId, phase: "paused" };
}

async function finishShadow(
  workspace: string, objectId: string, rolloutId: string, attemptId: string, outcome: NonNullable<ShadowAttempt["outcome"]>,
) {
  for (const pause of [0, 25, 75, 150]) {
    if (pause) await delay(pause);
    const snapshot = await readImprovementLedger(workspace, objectId);
    const attempt = snapshot.state.rollouts?.find(({ id }) => id === rolloutId)?.attempts.find(({ id }) => id === attemptId);
    if (!attempt || attempt.outcome) throw new Error("The shadow attempt changed before completion.");
    attempt.outcome = outcome;
    try {
      await writeImprovementStore(workspace, objectId, snapshot.state, snapshot.id);
      return;
    } catch (error) {
      if ((await readImprovementLedger(workspace, objectId)).id === snapshot.id) throw error;
    }
  }
  throw new Error("The shadow attempt remains unresolved after concurrent ledger updates.");
}

export async function shadowImprovement(workspace: string, objectId: string, rolloutId: string, requestId: string, inputPath: string) {
  const started = performance.now();
  if (!shadowRequestId.test(requestId)) throw new Error("Invalid shadow request ID.");
  const { id, state } = await readImprovementLedger(workspace, objectId);
  const rollout = state.rollouts?.at(-1);
  if (!rollout || rollout.id !== rolloutId) throw new Error("The improvement rollout is not current.");
  const health = rolloutHealth(state, rollout, await improvementExecutionIdentity());
  if (health.phase !== "shadow" || health.reasons.some((reason) => reason === "expired-rollout" || reason === "stale-rollout")) {
    throw new Error(`The improvement rollout cannot accept shadow inputs (${health.phase}, ${health.reasons.join(", ")}).`);
  }
  const existing = rollout.attempts.find((attempt) => attempt.requestId === requestId);
  if (existing) {
    if (!existing.outcome?.runId) throw new Error("The shadow request already has an unresolved or failed attempt.");
    const run = await runImprovement(workspace, objectId, await readImprovementJson(inputPath), rollout.trialId,
      undefined, shadowRunRequest(existing));
    return { objectId, rolloutId, attemptId: existing.id, outcome: existing.outcome, run };
  }
  if (rollout.attempts.length === maxShadowAttempts) throw new Error("The improvement rollout reached its attempt budget.");
  const attempt = { id: randomUUID(), requestId, startedAt: Math.max(Date.now(), rollout.startedAt) };
  rollout.attempts.push(attempt);
  await writeImprovementStore(workspace, objectId, state, id);

  let run: Awaited<ReturnType<typeof runImprovement>>;
  try {
    run = await runImprovement(workspace, objectId, await readImprovementJson(inputPath), rollout.trialId,
      undefined, shadowRunRequest(attempt));
  } catch (error) {
    await finishShadow(workspace, objectId, rolloutId, attempt.id,
      { status: "failed", runId: null, elapsedMs: performance.now() - started });
    throw error;
  }
  const outcome = { status: run.baseline.status === "returned" && run.candidate?.status === "returned" ? "returned" : "failed",
    runId: run.id, elapsedMs: performance.now() - started } as const;
  await finishShadow(workspace, objectId, rolloutId, attempt.id, outcome);
  return { objectId, rolloutId, attemptId: attempt.id, outcome, run };
}
