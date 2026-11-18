import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { evaluateImprovement, isImprovementDomain, validateImprovementArtifact } from "./improvement-domains.ts";
import { evaluatorIdentity, parseCases, scoringImprovementCases } from "./improvement.ts";
import { improvementCohorts } from "./improvement-identity.ts";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Challenge a candidate suite with curated mutations and independent labeled outcomes. */
export async function auditImprovementEvaluator(workspace: string, packet: unknown) {
  if (!object(packet) || packet.version !== 1 || !isImprovementDomain(packet.domain)
      || !Array.isArray(packet.mutants) || packet.mutants.length < 1 || packet.mutants.length > 16) {
    throw new Error("Evaluator audit needs a reference, a suite, independent challenges and 1–16 mutants.");
  }
  const { domain, reference } = packet;
  validateImprovementArtifact(domain, reference);
  const suite = parseCases(packet.suite);
  const challenge = parseCases(packet.challenge);
  const ids = new Set<string>();
  for (const mutant of packet.mutants) {
    if (!object(mutant) || typeof mutant.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(mutant.id) || ids.has(mutant.id)) {
      throw new Error("Invalid or repeated evaluator audit mutant.");
    }
    ids.add(mutant.id);
    validateImprovementArtifact(domain, mutant.artifact);
  }
  const cohorts = improvementCohorts(domain, [reference, ...packet.mutants.map(mutant => mutant.artifact)]);
  if (challenge.some(item => !cohorts.identified(item) || suite.some(entry => cohorts.overlap(entry, item)))) {
    throw new Error("Challenge IDs and inputs must be independent of the audited suite.");
  }
  const signal = AbortSignal.timeout(120_000);
  async function score(artifact: unknown) {
    return { suite: (await evaluateImprovement(domain, artifact, scoringImprovementCases(suite), { signal })).checks,
      challenge: (await evaluateImprovement(domain, artifact, scoringImprovementCases(challenge), { signal })).checks };
  }
  const baseline = await score(reference);
  const control = { passed: [...baseline.suite, ...baseline.challenge].every(({ passed }) => passed), ...baseline };
  const mutants = [];
  for (const mutant of packet.mutants) {
    signal.throwIfAborted();
    try {
      const scores = await score(mutant.artifact);
      const rejectedBySuite = scores.suite.some(({ passed }) => !passed);
      const rejectedByChallenge = scores.challenge.some(({ passed }) => !passed);
      const status = !rejectedByChallenge ? "unproven" : rejectedBySuite ? "caught" : "missed";
      mutants.push({ id: mutant.id, artifactSha256: digestImprovement(encodeImprovement(mutant.artifact)), status, ...scores });
    } catch (error) {
      signal.throwIfAborted();
      mutants.push({ id: mutant.id, status: "invalid", diagnostic: (error instanceof Error ? error.message : String(error)).slice(0, 2048) });
    }
  }
  const partition = (status: string) => mutants.filter((item) => item.status === status).map(({ id }) => id);
  const caught = partition("caught");
  const missed = partition("missed");
  const unproven = partition("unproven");
  const invalid = partition("invalid");
  const status = !control.passed || invalid.length > 0 ? "invalid" : missed.length > 0 || unproven.length > 0 ? "blocked" : "ready";
  const runs = join(workspace, "runs");
  await mkdir(runs, { recursive: true });
  const stage = await mkdtemp(join(runs, ".improvement-audit-"));
  const runDirectory = join(runs, basename(stage).slice(1));
  const source = encodeImprovement(packet);
  const report = { status, version: 1, runDirectory, domain, packetSha256: digestImprovement(source),
    evaluator: await evaluatorIdentity(), control, mutants, caught, missed, unproven, invalid };
  try {
    await Promise.all([writeFile(join(stage, "packet.json"), source, { flag: "wx" }),
      writeFile(join(stage, "report.json"), encodeImprovement(report), { flag: "wx" })]);
    await rename(stage, runDirectory);
    return report;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
