import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { executeImprovement, isImprovementDomain, validateImprovementArtifact } from "./improvement-domains.ts";
import {
  evaluatorIdentity, initializeImprovement, observeImprovement, parseCases, proposeImprovement,
  runImprovement, trialImprovement, type SuiteCase,
} from "./improvement.ts";
import { improvementCohorts } from "./improvement-identity.ts";
import { digestImprovement } from "./improvement-store.ts";

const name = /^[a-z][a-z0-9-]{0,63}$/u;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function abstentionChecks() {
  const workspace = await mkdtemp(join(tmpdir(), "ta-preflight-abstention-"));
  const seed = { rules: [], defaultQueue: "general" };
  const candidate = { ...seed, defaultQueue: "special" };
  const spec = { domain: "workflow", artifact: seed,
    cases: [{ id: "account", input: { topic: "account" }, expected: { queue: "general" }, protected: true }] };
  const outcome = (queue: string) => ({ source: "synthetic-review", baseline: { accepted: false, protectedPass: true },
    expected: { queue } });
  async function blocked(id: string, operation: () => Promise<unknown>, diagnostic: RegExp) {
    try {
      await operation();
      return { id, passed: false };
    } catch (error) {
      return { id, passed: error instanceof Error && diagnostic.test(error.message) };
    }
  }
  try {
    execFileSync("git", ["init", "-q", workspace]);
    const { release } = await initializeImprovement(workspace, "routing", spec);
    const proposal = (developmentRuns: string[]) =>
      trialImprovement(workspace, "routing", { parent: release.id, artifact: seed, developmentRuns });
    const pool = () => proposeImprovement(workspace, "routing", { parent: release.id, budget: 1, candidates: [candidate] });
    const results = [
      await blocked("missing-development-evidence", pool, /requires corrected development feedback/i),
      await blocked("same-artifact", () => proposal([]), /equals the active release/i),
    ];
    for (const queue of ["special", "review"]) {
      const run = await runImprovement(workspace, "routing", { topic: "order" });
      await observeImprovement(workspace, "routing", run.id, outcome(queue));
    }
    results.push(await blocked("conflicting-labels", pool, /disagree on the same input/i));
    await initializeImprovement(workspace, "waiting", { ...spec, gate: { minPairs: 1, minAgeMs: 60_000 } });
    const waiting = await runImprovement(workspace, "waiting", { topic: "order" });
    results.push(await blocked("immature-feedback", () => observeImprovement(workspace, "waiting", waiting.id,
      outcome("special")), /not mature/i));
    return results;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

function independent(cohorts: ReturnType<typeof improvementCohorts>, cases: SuiteCase[], earlier: SuiteCase[]) {
  const seen = [...earlier];
  for (const item of cases) {
    if (!cohorts.identified(item) || seen.some((prior) => cohorts.overlap(prior, item))) throw new Error("Experiment cohort overlaps a reserved or earlier cohort.");
    seen.push(item);
  }
}

export async function verifyExperiment(bytes: Buffer, expectedSha256: string) {
  const protocolSha256 = digestImprovement(bytes);
  if (protocolSha256 !== expectedSha256) throw new Error("The frozen protocol SHA-256 differs.");
  const packet: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!object(packet) || packet.version !== 1 || packet.mode !== "synthetic" || !isImprovementDomain(packet.domain)
      || typeof packet.id !== "string" || !name.test(packet.id) || !object(packet.protocol)
      || !Array.isArray(packet.rounds) || packet.rounds.length < 2 || packet.rounds.length > 6) {
    throw new Error("Preflight requires a versioned synthetic experiment with two to six cohort rounds.");
  }
  const { domain, protocol } = packet;
  const operatorBudgetSeconds = protocol.operatorBudgetSeconds;
  const pairedEffectFloor = protocol.pairedEffectFloor;
  if (protocol.primaryMetric !== "paired-exact-pass-rate" || !Number.isSafeInteger(operatorBudgetSeconds)
      || Number(operatorBudgetSeconds) < 1 || Number(operatorBudgetSeconds) > 86_400
      || typeof pairedEffectFloor !== "number" || !(pairedEffectFloor > 0 && pairedEffectFloor <= 1)) {
    throw new Error("Preflight requires a frozen metric, minimum effect and equal operator budget.");
  }
  validateImprovementArtifact(domain, packet.reference);
  validateImprovementArtifact(domain, packet.weakControl);
  if (isDeepStrictEqual(packet.reference, packet.weakControl)) throw new Error("Weak control must use a different artifact.");
  const anchor = parseCases(packet.anchor);
  const cohorts = improvementCohorts(domain, [packet.reference, packet.weakControl]);
  independent(cohorts, anchor, []);
  const developmentHistory: SuiteCase[] = [];
  const holdoutHistory: SuiteCase[] = [];
  const rounds = packet.rounds.map((round) => {
    if (!object(round)) throw new Error("Invalid experiment cohort round.");
    const development = parseCases(round.development);
    const holdout = parseCases(round.holdout);
    independent(cohorts, development, domain === "record-linkage" ? [...anchor, ...developmentHistory, ...holdoutHistory] : anchor);
    independent(cohorts, holdout, [...anchor, ...developmentHistory, ...holdoutHistory, ...development]);
    developmentHistory.push(...development);
    holdoutHistory.push(...holdout);
    return { development: development.length, holdout: holdout.length };
  });
  const subjects = [...anchor, ...holdoutHistory];
  if (subjects.length < 4 || subjects.length % 2) throw new Error("Balanced preflight requires an even number of at least four scored cases.");
  const signal = AbortSignal.timeout(120_000);
  const firstArmCounts = [0, 0];
  const armElapsedMs = [0, 0];
  let disagreements = 0;
  let referencePasses = 0;
  let regressions = 0;
  for (const [index, item] of subjects.entries()) {
    const first = (index + Number.parseInt(protocolSha256[0], 16)) % 2;
    firstArmCounts[first]++;
    const arms = [];
    for (const slot of [first, 1 - first]) {
      const start = performance.now();
      arms[slot] = await executeImprovement(domain, structuredClone(packet.reference), item.input, { signal });
      armElapsedMs[slot] += performance.now() - start;
    }
    if (!isDeepStrictEqual(arms[0], arms[1])) disagreements++;
    const referencePass = isDeepStrictEqual(arms[0], item.expected);
    if (referencePass) referencePasses++;
    const weak = await executeImprovement(domain, packet.weakControl, item.input, { signal });
    if (referencePass && !isDeepStrictEqual(weak, item.expected)) regressions++;
  }
  const syntheticAbstention = await abstentionChecks();
  const ready = disagreements === 0 && referencePasses === subjects.length
    && regressions / subjects.length >= pairedEffectFloor && syntheticAbstention.every(({ passed }) => passed);
  return { id: packet.id, mode: "synthetic", status: ready ? "ready" : "blocked", protocolSha256,
    evaluator: await evaluatorIdentity(), metric: protocol.primaryMetric, pairedEffectFloor, operatorBudgetSeconds,
    operatorSecondsObserved: null, modelCostObserved: null, cohorts: { anchor: anchor.length, rounds },
    sameVersion: { cases: subjects.length, referencePasses, disagreements, firstArmCounts, armElapsedMs },
    weakControl: { regressions, pairedRateDelta: regressions / subjects.length }, abstention: syntheticAbstention };
}
