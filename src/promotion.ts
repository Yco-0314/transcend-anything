import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { benchmarkArmNames, currentBenchmarkIncumbent, scoreBenchmark, type BenchmarkIncumbent } from "./benchmark.ts";
import { collectCodeRevisions, sameCodeRevisions, subprocessProjector, type CodeRevisions } from "./code-projectors.ts";
import { decideIncumbentPromotion, decidePromotion, type IncumbentPair, type PromotionPair } from "./promotion-policy.ts";
import { replay } from "./trial.ts";

async function trialSources(directory: string): Promise<Set<string>> {
  const fixtures = join(directory, "fixtures");
  const samples = JSON.parse(await readFile(join(fixtures, "cases.json"), "utf8")) as {
    directory: string;
    expected: { file: string }[];
    expectedUnknowns?: { file: string }[];
  }[];
  const digests = new Set<string>();
  for (const sample of samples) {
    const files = new Set([...sample.expected, ...(sample.expectedUnknowns ?? [])].map(({ file }) => file));
    for (const file of files) {
      const source = await readFile(join(fixtures, sample.directory, file));
      digests.add(createHash("sha256").update(source).digest("hex"));
    }
  }
  return digests;
}

type ScoredBenchmark = Awaited<ReturnType<typeof scoreBenchmark>>;

interface Requalification {
  requalifyReleaseId: string;
  incumbent?: BenchmarkIncumbent;
}

async function verifiedIncumbent(project: string, code: CodeRevisions, policySha256: string, requalification?: Requalification) {
  if (requalification === undefined) return currentBenchmarkIncumbent(project, code, policySha256);
  const { releaseStatus } = await import("./release.ts");
  const current = await releaseStatus(project);
  if (current.status !== "active" || current.releaseId !== requalification.requalifyReleaseId
    || current.provenance.kind !== "promotion" || !sameCodeRevisions(code, current.provenance.code)
    || current.policySha256 !== policySha256) {
    throw new Error("The trial does not match the active TA release selected for requalification.");
  }
  const incumbent = requalification.incumbent;
  if ((incumbent?.releaseId ?? null) !== current.qualificationBaselineReleaseId
    || (incumbent !== undefined && (
      incumbent.commit !== code.baselineCommit || incumbent.projectorSha256 !== code.baselineSourceSha256
      || incumbent.policySha256 !== policySha256
    ))) {
    throw new Error("The trial baseline does not match the previous TA release selected for requalification.");
  }
  return incumbent;
}

export async function checkPromotion(project: string, codeTrial: string, benchmarks: string[], requalification?: Requalification) {
  const trialDirectory = resolve(codeTrial);
  const benchmarkDirectories = benchmarks.map((directory) => resolve(directory));
  const runDirectory = join(project, "runs", `promotion-${randomUUID()}`);
  await mkdir(runDirectory, { recursive: true });
  const save = async <T extends object>(result: T) => {
    const decision = { runDirectory, trialDirectory, benchmarkDirectories, ...result };
    await writeFile(join(runDirectory, "decision.json"), JSON.stringify(decision, null, 2) + "\n");
    return decision;
  };

  const referenced: Pick<ScoredBenchmark, "runDirectory" | "schemaVersion" | "suite" | "protocolSha256" | "arms" | "results" | "incumbent">[] = [];
  let code: CodeRevisions | undefined;
  let policySha256: string | undefined;
  try {
    if (benchmarkDirectories.length === 0) throw new Error("At least one benchmark archive is required.");
    if (new Set(benchmarkDirectories).size !== benchmarkDirectories.length) {
      throw new Error("A benchmark archive cannot be counted twice.");
    }

    const archivedTrial = JSON.parse(await readFile(join(trialDirectory, "report.json"), "utf8")) as {
      code?: CodeRevisions;
      candidatePolicySha256?: string;
    };
    const declared = archivedTrial.code;
    if (!declared) throw new Error("Promotion check requires a source-code trial archive.");
    const pinned = await collectCodeRevisions(project, declared.baselineCommit, declared.candidateCommit);
    if (!sameCodeRevisions(pinned.code, declared)) {
      throw new Error("Archive projector sources do not match the recorded Git revisions.");
    }
    code = pinned.code;
    const incumbent = await verifiedIncumbent(project, code, archivedTrial.candidatePolicySha256 ?? "", requalification);
    const trial = await replay(trialDirectory, code);
    if (trial.baselinePolicySha256 !== trial.candidatePolicySha256) {
      throw new Error("Source-code trial must compare both revisions under the same policy.");
    }
    policySha256 = trial.candidatePolicySha256;
    const verification = incumbent === undefined ? undefined : {
      project,
      incumbent,
      code,
      projectors: {
        baseline: subprocessProjector(pinned.baselineSource),
        candidate: subprocessProjector(pinned.candidateSource),
      },
    };
    const verifiedTrial = { casesSha256: trial.casesSha256, improvements: trial.improvements,
      regressions: trial.regressions, assertionRegressions: trial.assertionRegressions };
    if (trial.status !== "eligible") {
      return await save({ status: "blocked" as const, code, policySha256, trial: verifiedTrial,
        reasons: ["Source-code trial did not pass the regression gate."] });
    }

    const trialDigests = await trialSources(trialDirectory);
    const heldOutDigests = new Set<string>();
    const comparisons: PromotionPair[] = [];
    const incumbentComparisons: IncumbentPair[] = [];
    for (const directory of benchmarkDirectories) {
      const scored = await scoreBenchmark(directory, false, verification);
      if (!sameCodeRevisions(code, scored.code) || scored.policySha256 !== policySha256) {
        throw new Error(`Benchmark candidate or policy does not match the source-code trial: ${directory}.`);
      }
      const { runDirectory: benchmarkDirectory, schemaVersion, suite, protocolSha256, arms, results,
        incumbent: fixedComparison } = scored;
      if ((fixedComparison === undefined) !== (incumbent === undefined)) {
        throw new Error("Benchmark was prepared for a different TA baseline.");
      }
      referenced.push({ runDirectory: benchmarkDirectory, suite, protocolSha256, arms, results,
        ...(schemaVersion === undefined ? {} : { schemaVersion }),
        ...(fixedComparison === undefined ? {} : { incumbent: fixedComparison }) });
      if (fixedComparison !== undefined) incumbentComparisons.push(...fixedComparison.results);
      const names = benchmarkArmNames(schemaVersion);
      const projectedById = new Map(results.filter(({ arm }) => arm === names.projected).map((result) => [result.id, result]));
      for (const raw of results.filter(({ arm }) => arm === names.raw)) {
        const projected = projectedById.get(raw.id);
        if (!projected || projected.sourceSha256 !== raw.sourceSha256) {
          throw new Error(`Benchmark evidence is missing a comparison pair: ${raw.id}.`);
        }
        if (!raw.answerValid || !projected.answerValid) {
          throw new Error(`Benchmark requires a structured answer in both arms: ${raw.id}.`);
        }
        if (trialDigests.has(raw.sourceSha256)) {
          throw new Error(`Benchmark reuses source from the code trial: ${raw.id}.`);
        }
        if (heldOutDigests.has(raw.sourceSha256)) {
          throw new Error(`Benchmark resubmits an already evaluated source: ${raw.id}.`);
        }
        heldOutDigests.add(raw.sourceSha256);
        comparisons.push({
          id: raw.id, raw: raw.score, projected: projected.score,
          rawInputBytes: raw.inputBytes, projectedInputBytes: projected.inputBytes,
        });
      }
    }

    if (!isDeepStrictEqual(incumbent, await verifiedIncumbent(project, code, policySha256, requalification))) {
      throw new Error("The active TA release changed during the promotion check.");
    }
    const { rawInputBytes, projectedInputBytes, ...decision } = decidePromotion(comparisons);
    // Existing approvals bind the complete legacy decision and must replay with the same fields.
    const schemaVersion = referenced.find((benchmark) => benchmark.schemaVersion !== undefined)?.schemaVersion;
    const inputBytes = schemaVersion === undefined
      ? { reaInputBytes: rawInputBytes, taInputBytes: projectedInputBytes }
      : { schemaVersion, rawInputBytes, projectedInputBytes };
    const incumbentComparison = incumbent === undefined ? undefined : decideIncumbentPromotion(incumbentComparisons);
    return await save({
      code, policySha256, trial: verifiedTrial, benchmarks: referenced,
      ...decision, ...inputBytes,
      ...(incumbentComparison === undefined ? {} : {
        activeRelease: incumbent,
        incumbentComparison,
        status: decision.status === "ready" && incumbentComparison.status === "ready" ? "ready" as const : "blocked" as const,
        reasons: [...decision.reasons, ...incumbentComparison.reasons],
      }),
    });
  } catch (error) {
    return await save({
      status: "invalid" as const, code, policySha256, benchmarks: referenced,
      reasons: [error instanceof Error ? error.message : String(error)],
    });
  }
}
