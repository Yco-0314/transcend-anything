import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { createAnalyzer } from "./analyze.ts";
import {
  collectCodeRevisions,
  readCodeProjectors,
  sameCodeRevisions,
  writeCodeSources,
  type CodeProjectors,
  type CodeRevisions,
} from "./code-projectors.ts";
import { evaluate, type Analyze, type CaseResult } from "./evaluate.ts";
import { readPolicy } from "./policy.ts";
import { propose, selectStrategyEvidence, type PolicyProposalEvidence } from "./propose.ts";
import { createStrategy, readActiveStrategy, type Strategy } from "./strategy-release.ts";
import { openTrialArchive, recordProjection, sealTrialArchive, type ProjectionTrace } from "./trial-archive.ts";
import type { EvidenceFacts, Policy } from "./types.ts";

export type CandidateSource =
  | { kind: "enumerated-policy" }
  | { kind: "supplied-policy"; path: string }
  | { kind: "codex-cli" };

const formatJson = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const digestPolicy = (policy: Policy) => sha256(formatJson(policy));

type Comparison = Awaited<ReturnType<typeof compare>>;
type Outcome = "invalid" | "eligible" | "rejected";

function outcome(report: Comparison): Outcome {
  return !report.valid ? "invalid" : report.eligible ? "eligible" : "rejected";
}

function developmentFailures(results: CaseResult[]): string[] {
  return results.filter(({ suite }) => suite === "development").flatMap(({ id, errors }) =>
    errors.map((error) => `${id}: ${error}`),
  );
}

type ProposalRecord = {
  strategy: Strategy & { releaseId: string | null };
  evidence: { id: string; kind: "report" | "source" };
  sourceEvidenceId?: string;
  inputSha256: string;
  promptSha256: string;
};

function developmentSourceEvidence(test: CaseResult, observation: EvidenceFacts): PolicyProposalEvidence {
  const relevant = observation.links.filter(({ kind }) => kind === "named-reexport");
  const links = relevant.slice(0, 8);
  return {
    caseId: test.id,
    inputSha256: test.inputSha256,
    provider: observation.provider,
    links,
    omittedLinks: relevant.length - links.length,
  };
}

export async function compare(
  fixtureDirectory: string,
  baseline: Policy,
  candidate: Policy,
  analyzer = createAnalyzer(),
  projectors?: CodeProjectors,
  projections?: ProjectionTrace,
) {
  function useProjector(side: keyof CodeProjectors, project: CodeProjectors["baseline"]) {
    return async (directory: string, policy: Policy) => {
      const analysis = await project(await analyzer.observe(directory), policy);
      projections?.[side].push(recordProjection(analysis));
      return analysis;
    };
  }
  const analyzeBaseline = projectors === undefined ? analyzer.analyze
    : useProjector("baseline", projectors.baseline);
  const analyzeCandidate = projectors === undefined ? analyzeBaseline
    : useProjector("candidate", projectors.candidate);
  const result = await evaluate(fixtureDirectory, analyzeBaseline, baseline, candidate, undefined, analyzeCandidate);
  return {
    ...result,
    nodeVersion: process.version,
    baselinePolicySha256: digestPolicy(baseline),
    candidatePolicySha256: digestPolicy(candidate),
    extraction: { ...analyzer.metrics },
  };
}

export async function iterate(project: string, source: CandidateSource, assets = project) {
  const started = performance.now();
  const baseline = await readPolicy(join(assets, "policy.json"));
  const runDirectory = join(project, "runs", randomUUID());
  const evidenceDirectory = join(runDirectory, "evidence");
  const runFixtures = join(runDirectory, "fixtures");
  await mkdir(evidenceDirectory, { recursive: true });
  const analyzer = createAnalyzer(evidenceDirectory);
  const saveReport = async <T>(report: T): Promise<T> => {
    await writeFile(join(runDirectory, "report.json"), formatJson(report));
    return report;
  };

  let proposal: ProposalRecord | undefined;
  let proposalMs: number | null = null;
  try {
    await cp(join(assets, "fixtures"), runFixtures, { recursive: true });
    await writeFile(join(runDirectory, "baseline.json"), formatJson(baseline));

    let candidate: Policy;
    switch (source.kind) {
      case "enumerated-policy":
        candidate = { namedReexports: !baseline.namedReexports };
        break;
      case "supplied-policy":
        candidate = await readPolicy(source.path);
        break;
      case "codex-cli": {
        const active = await readActiveStrategy(project);
        const strategy = {
          ...(active?.strategy ?? createStrategy("reported-first")),
          releaseId: active?.releaseId ?? null,
        };
        const observations = new Map<string, EvidenceFacts>();
        const analyzeDevelopment: Analyze = strategy.order === "reported-first" ? analyzer.analyze : async (directory, policy) => {
          const observation = await analyzer.observe(directory);
          observations.set(observation.sourceEvidenceId, observation);
          return analyzer.analyze(directory, policy);
        };
        const development = await evaluate(runFixtures, analyzeDevelopment, baseline, baseline, "development");
        if (!development.valid) throw new Error("Development extraction failed.");
        const failures = developmentFailures(development.baseline);
        if (failures.length === 0) {
          return await saveReport({
            status: "no-development-failures" as const, runDirectory, extraction: analyzer.metrics,
          });
        }
        const failureReport = { id: "development-failures", kind: "report" as const, matchesFailure: false };
        const sources = development.baseline.filter((item) => observations.has(item.sourceEvidenceId ?? "")).map((item) => ({
          id: `source-${item.id}`, kind: "source" as const, matchesFailure: !item.pass, item,
        }));
        const selected = selectStrategyEvidence(strategy.order, [failureReport, ...sources]) ?? failureReport;
        let evidence: PolicyProposalEvidence | undefined;
        let sourceEvidenceId: string | undefined;
        let shownFailures = failures;
        if (selected.kind === "source") {
          const observation = observations.get(selected.item.sourceEvidenceId ?? "");
          if (observation === undefined) throw new Error("Checked source evidence is unavailable for the proposal.");
          sourceEvidenceId = observation.sourceEvidenceId;
          evidence = developmentSourceEvidence(selected.item, observation);
          shownFailures = developmentFailures([selected.item]);
        }
        const proposalStarted = performance.now();
        try {
          candidate = await propose(baseline, shownFailures, {
            sourceEvidence: evidence,
            async recordRequest({ input, prompt }) {
              const provenance = {
                strategy,
                evidence: { id: selected.id, kind: selected.kind },
                ...(sourceEvidenceId === undefined ? {} : { sourceEvidenceId }),
              };
              const content = formatJson({ ...provenance, input: JSON.parse(input), prompt });
              await writeFile(join(runDirectory, "proposal-input.json"), content);
              proposal = {
                ...provenance, inputSha256: sha256(content), promptSha256: sha256(prompt),
              };
            },
          });
        } finally {
          proposalMs = performance.now() - proposalStarted;
        }
        break;
      }
    }

    await writeFile(join(runDirectory, "candidate.json"), formatJson(candidate));
    const comparison = await compare(runFixtures, baseline, candidate, analyzer);
    const failures = developmentFailures(comparison.baseline);
    return await saveReport({
      status: outcome(comparison),
      runDirectory,
      developmentFailures: failures,
      candidateSource: source.kind,
      proposalMs,
      ...(proposal === undefined ? {} : { proposal }),
      totalMs: performance.now() - started,
      ...comparison,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await saveReport({
      status: "invalid", reason, extraction: analyzer.metrics,
      ...(proposal === undefined ? {} : { proposal, proposalMs }),
    });
    throw new Error(`${reason} Run record: ${runDirectory}`, { cause: error });
  }
}

export async function iterateCode(project: string, baselineRef: string, candidateRef: string, policyPath: string, assets = project) {
  const started = performance.now();
  const { code, baselineSource, candidateSource } = await collectCodeRevisions(project, baselineRef, candidateRef);
  const policy = await readPolicy(policyPath);
  const runDirectory = join(project, "runs", randomUUID());
  const evidenceDirectory = join(runDirectory, "evidence");
  const fixtureDirectory = join(runDirectory, "fixtures");
  await mkdir(evidenceDirectory, { recursive: true });
  const analyzer = createAnalyzer(evidenceDirectory);

  try {
    await cp(join(assets, "fixtures"), fixtureDirectory, { recursive: true });
    const manifest = join(fixtureDirectory, "cases.json");
    const [standard, additional] = await Promise.all([
      readFile(manifest, "utf8"),
      readFile(join(fixtureDirectory, "code-cases.json"), "utf8"),
    ]);
    await Promise.all([
      writeFile(manifest, formatJson([...JSON.parse(standard), ...JSON.parse(additional)])),
      writeFile(join(runDirectory, "baseline.json"), formatJson(policy)),
      writeFile(join(runDirectory, "candidate.json"), formatJson(policy)),
      writeCodeSources(runDirectory, baselineSource, candidateSource),
    ]);
    const projectors = await readCodeProjectors(runDirectory, code);
    const projections: ProjectionTrace = { baseline: [], candidate: [] };
    const comparison = await compare(fixtureDirectory, policy, policy, analyzer, projectors, projections);
    const report = {
      status: outcome(comparison),
      runDirectory,
      candidateSource: "git-code",
      code,
      totalMs: performance.now() - started,
      ...comparison,
    };
    await writeFile(join(runDirectory, "report.json"), formatJson(report));
    if (comparison.valid) await sealTrialArchive(runDirectory, report, projections);
    return report;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await writeFile(join(runDirectory, "report.json"), formatJson({
      status: "invalid", code, reason, extraction: analyzer.metrics,
    }));
    throw new Error(`${reason} Run record: ${runDirectory}`, { cause: error });
  }
}

function caseInputs(results: CaseResult[]): string {
  return JSON.stringify(results.map(({ id, suite, inputSha256 }) => [id, suite, inputSha256]));
}

function sameCaseOutcomes(actual: CaseResult[], recorded: CaseResult[]): boolean {
  return actual.length === recorded.length && actual.every((result, index) => {
    const previous = recorded[index];
    if (result.id !== previous.id || result.status !== previous.status) return false;
    // Older reports retain only whole-case outcomes.
    if (previous.assertionFailures === undefined) return true;
    const assertions = (failures: CaseResult["assertionFailures"]) =>
      JSON.stringify(failures.map(({ assertion }) => assertion).sort());
    return assertions(result.assertionFailures) === assertions(previous.assertionFailures);
  });
}

function regressedChecks(results: Comparison["regressedAssertions"]): string {
  return JSON.stringify(results.map(({ id, suite, assertion }) =>
    JSON.stringify([id, suite, assertion]),
  ).sort());
}

export async function replay(directory: string, expectedCode?: CodeRevisions) {
  return replayTrial(directory, expectedCode, false);
}

export async function replayArchivedEvidence(directory: string) {
  return replayTrial(directory, undefined, true);
}

async function replayTrial(directory: string, expectedCode: CodeRevisions | undefined, useArchive: boolean) {
  const runDirectory = resolve(directory);
  const fixtureDirectory = join(runDirectory, "fixtures");
  const recorded = JSON.parse(await readFile(join(runDirectory, "report.json"), "utf8")) as
    Comparison & { status?: string; code?: CodeRevisions; proposal?: ProposalRecord };
  if (
    !recorded || !["eligible", "rejected"].includes(recorded.status ?? "")
    || recorded.valid !== true || !Array.isArray(recorded.baseline) || !Array.isArray(recorded.candidate)
  ) {
    throw new Error("Archive does not contain a completed trial to replay.");
  }
  if (recorded.proposal !== undefined) {
    const request = await readFile(join(runDirectory, "proposal-input.json")).catch((cause: unknown) => {
      throw new Error("Archived proposal request is unavailable.", { cause });
    });
    if (sha256(request) !== recorded.proposal?.inputSha256) {
      throw new Error("Archived proposal request differs from the recorded trial.");
    }
  }

  const [baseline, candidate, manifest] = await Promise.all([
    readPolicy(join(runDirectory, "baseline.json")),
    readPolicy(join(runDirectory, "candidate.json")),
    readFile(join(fixtureDirectory, "cases.json")),
  ]);
  if (sha256(manifest) !== recorded.casesSha256) {
    throw new Error("Archive fixture manifest differs from the recorded trial.");
  }
  if (
    digestPolicy(baseline) !== recorded.baselinePolicySha256
    || digestPolicy(candidate) !== recorded.candidatePolicySha256
  ) {
    throw new Error("Archive policies differ from the recorded trial.");
  }

  if (expectedCode && !sameCodeRevisions(expectedCode, recorded.code)) {
    throw new Error("Archive projector sources do not match the recorded Git revisions.");
  }
  if (useArchive && recorded.code === undefined) {
    throw new Error("Archived-evidence replay requires a sealed source-code trial.");
  }
  const archive = useArchive ? await openTrialArchive(runDirectory, recorded) : undefined;
  const projectors = recorded.code === undefined ? undefined : await readCodeProjectors(runDirectory, recorded.code);
  const projections: ProjectionTrace | undefined = archive ? { baseline: [], candidate: [] } : undefined;
  const comparison = await compare(fixtureDirectory, baseline, candidate, createAnalyzer(undefined, archive?.observe), projectors, projections);
  if (comparison.casesSha256 !== recorded.casesSha256) {
    throw new Error("Archive fixture manifest differs from the recorded trial.");
  }
  if (
    caseInputs(comparison.baseline) !== caseInputs(recorded.baseline)
    || caseInputs(comparison.candidate) !== caseInputs(recorded.candidate)
  ) {
    throw new Error("Archive fixture inputs differ from the recorded trial.");
  }

  const status = outcome(comparison);
  if (
    status !== recorded.status
    || comparison.improvements !== recorded.improvements
    || comparison.regressions !== recorded.regressions
    || !sameCaseOutcomes(comparison.baseline, recorded.baseline)
    || !sameCaseOutcomes(comparison.candidate, recorded.candidate)
    || (recorded.assertionRegressions !== undefined
      && comparison.assertionRegressions !== recorded.assertionRegressions)
    || (recorded.regressedAssertions !== undefined
      && regressedChecks(comparison.regressedAssertions) !== regressedChecks(recorded.regressedAssertions))
  ) {
    throw new Error("Replay outcome differs from the recorded trial under the current evaluator.");
  }
  if (projections) archive?.checkProjections(projections);
  return { status, reproduced: true, runDirectory, ...(recorded.code ? { code: recorded.code } : {}),
    ...(recorded.proposal ? { proposal: recorded.proposal } : {}),
    ...(archive ? { evidenceSource: "archive" as const } : {}), ...comparison };
}
