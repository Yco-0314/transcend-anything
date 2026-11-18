import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { validateImprovementArtifact } from "./improvement-domains.ts";
import { inputIdentity } from "./improvement-identity.ts";
import { learningPacketByteLimit, observeLearningCandidate, validateLearningPacket } from "./improvement-learning.ts";
import { digestImprovement } from "./improvement-store.ts";
import { readBounded } from "./local-archive.ts";

type Packet = ReturnType<typeof validateLearningPacket>;
type Round = Packet["rounds"][number];
type Candidate = {
  actions: string[];
  candidateSha256: string | null;
  status: "accepted" | "rejected" | "error" | "timeout" | "budget-exhausted";
  deadlineMs: number | null;
  deadlineSource: "campaign" | "audit" | null;
  passedCaseIndexes: number[] | null;
  error?: string;
};

const maxEvaluationBudgetMs = 120_000;

async function auditRound(round: Round, packet: Packet, expires: number) {
  const candidates: Candidate[] = [];
  const byDigest = new Map<string, Candidate>();
  const reachable = round.cases.map(() => false);
  for (const action of packet.actions) {
    const candidate = round.candidates[action];
    let digest: string;
    try {
      validateImprovementArtifact(round.kind, candidate);
      digest = inputIdentity(candidate);
    } catch (cause) {
      candidates.push({ actions: [action], candidateSha256: null, status: "error", deadlineMs: null, deadlineSource: null,
        passedCaseIndexes: null, error: String(cause).slice(0, 256) });
      continue;
    }
    const alias = byDigest.get(digest);
    if (alias) {
      alias.actions.push(action);
      continue;
    }
    const entry: Candidate = { actions: [action], candidateSha256: digest, status: "budget-exhausted",
      deadlineMs: null, deadlineSource: null, passedCaseIndexes: null };
    byDigest.set(digest, entry);
    candidates.push(entry);
    const deadline = Math.min(packet.deadlineMs, Math.floor(expires - performance.now()));
    if (deadline < 1) continue;
    entry.deadlineMs = deadline;
    entry.deadlineSource = deadline < packet.deadlineMs ? "audit" : "campaign";
    const observed = await observeLearningCandidate(round, action, round.cases, deadline);
    entry.status = observed.status;
    if (observed.error) entry.error = observed.error.slice(0, 256);
    if (observed.status === "accepted" || observed.status === "rejected") {
      const passed: number[] = [];
      for (const [index, check] of observed.checks!.entries()) {
        if (check.passed) {
          reachable[index] = true;
          passed.push(index);
        }
      }
      entry.passedCaseIndexes = passed;
    }
  }
  const incomplete = candidates.some((candidate) => candidate.passedCaseIndexes === null);
  const cases = round.cases.map((item, index) => ({ id: item.id, protected: item.protected === true,
    status: reachable[index] ? "reachable" : incomplete ? "unknown" : "common-failure" }));
  const best = Math.max(...candidates.map((entry) => entry.passedCaseIndexes?.length ?? 0));
  return { id: round.id, family: round.family, kind: round.kind, candidates, cases,
    bestSingleActionCases: { lower: best, upper: incomplete ? cases.length : best, total: cases.length } };
}

function summarize(rows: Awaited<ReturnType<typeof auditRound>>[]) {
  let roundLower = 0, roundUpper = 0, bestLower = 0, bestUpper = 0, total = 0;
  let commonFailures = 0, unresolvedCases = 0, distinctEvaluations = 0;
  for (const { cases, candidates, bestSingleActionCases: best } of rows) {
    roundLower += Number(best.lower === cases.length);
    roundUpper += Number(best.upper === cases.length);
    bestLower += best.lower;
    bestUpper += best.upper;
    total += cases.length;
    commonFailures += cases.filter((item) => item.status === "common-failure").length;
    unresolvedCases += cases.filter((item) => item.status === "unknown").length;
    distinctEvaluations += candidates.filter((entry) => entry.deadlineMs !== null).length;
  }
  return { rounds: { lower: roundLower, upper: roundUpper, total: rows.length },
    bestSingleActionCases: { lower: bestLower, upper: bestUpper, total },
    individuallyReachableCases: { lower: total - commonFailures - unresolvedCases, upper: total - commonFailures, total },
    commonFailures, unresolvedCases, distinctEvaluations };
}

export async function auditImprovementLearning(directory: string, packetSha256: string, evaluationBudgetMs = maxEvaluationBudgetMs) {
  if (!/^[a-f0-9]{64}$/u.test(packetSha256)) throw new Error("Invalid learning audit packet SHA-256.");
  if (!Number.isSafeInteger(evaluationBudgetMs) || evaluationBudgetMs < 1 || evaluationBudgetMs > maxEvaluationBudgetMs) {
    throw new Error("Invalid learning audit evaluation budget.");
  }
  const bytes = await readBounded(join(resolve(directory), "packet.json"), learningPacketByteLimit);
  if (digestImprovement(bytes) !== packetSha256) throw new Error("Learning audit packet digest mismatch.");
  const packet = validateLearningPacket(JSON.parse(bytes.toString("utf8")));
  const holdout = packet.rounds.filter((round) => round.phase === "holdout");
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const linkage = packet.rounds.some(round => round.kind === "record-linkage");
  const modules = ["improvement-learning-audit", "improvement-learning", "improvement-domains",
    "improvement-identity", ...(packet.schemaVersion === 2 || linkage ? ["improvement-learning-cohort"] : []), ...(linkage ? ["record-linkage"] : [])];
  const moduleSha256 = Object.fromEntries(await Promise.all(modules.map(async (name) =>
    [name, digestImprovement(await readFile(new URL(`./${name}.${extension}`, import.meta.url)))])));
  const expires = performance.now() + evaluationBudgetMs;
  const rounds = [];
  for (const round of holdout) rounds.push(await auditRound(round, packet, expires));
  return { schemaVersion: 1, mode: "retrospective-catalog-audit", packetSha256, campaignVersion: packet.schemaVersion,
    evidence: packet.evidence, implementation: { moduleSha256, node: process.version },
    budget: { evaluationBudgetMs, deadlineMsPerSuite: packet.deadlineMs, maximumSuites: holdout.length * packet.actions.length,
      maximumCaseEvaluations: holdout.reduce((sum, round) => sum + round.cases.length * packet.actions.length, 0) },
    rounds, holdout: summarize(rounds), ...(packet.schemaVersion === 2 && { continuation: summarize(rounds.slice(1)) }) };
}
