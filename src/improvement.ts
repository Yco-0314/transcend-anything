import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import {
  evaluateImprovement, executeImprovement, isImprovementDomain, validateImprovementArtifact, type ImprovementDomain,
} from "./improvement-domains.ts";
import {
  digestImprovement, encodeImprovement, exportImprovementStore, importImprovementStore,
  readImprovementStore, writeImprovementStore,
} from "./improvement-store.ts";

import {
  digestPattern, improvementLineage, releaseCohorts, reviewedCohorts, improvementExecutionIdentity, inputIdentity, sameImprovementCohort, validExecutionIdentity,
  validSourceProvenance, type CohortInput, type ExecutionIdentity, type SourceProvenance,
} from "./improvement-identity.ts";
import { pausePendingRollout, rolloutHealth, validateRollouts, type Rollout } from "./improvement-rollout-state.ts";
import { collectionFeedbackDigest, learnCollectionSearch, validateCollectionSearch, type CollectionSearch, type CollectionTraining } from "./collection-search-history.ts";
import { validateLinkageSearch, type LinkagePlanning } from "./record-linkage-proposals.ts";
import { validateReviewedSearch, type FeedbackWindowSearch, type RequiredFieldSearch, type ReviewQueryEvidence } from "./feedback-window-search.ts";

export { sameImprovementCohort } from "./improvement-identity.ts";

type Check = { id: string; passed: boolean; protected: boolean };
export type SuiteCase = { id: string; input: unknown; expected: unknown; protected?: boolean;
  provenance?: Pick<SourceProvenance, "artifactSha256"> | SourceProvenance };
type Gate = { minPairs: number; minAgeMs: number; feedbackBasis?: "exact-output" };
export type Release = { id: string; parent: string | null; artifact: unknown; trialId: string | null;
  qualificationRuns?: string[]; execution?: ExecutionIdentity; seedChecksSha256?: string; group?: { id: string; round: string };
  rolloutId?: string; qualificationSha256?: string };
type Decision = {
  baseline: Check[]; candidate: Check[]; gained: string[]; lost: string[]; failedProtected: string[];
  status: "ready" | "blocked" | "invalid"; diagnostic?: string;
};
type SearchAttempt = { artifactSha256: string; casesPassed: number; elapsedMs: number; valid: boolean };
type Search = { budget: number; attempts: SearchAttempt[]; method?: string; collection?: CollectionSearch;
  linkage?: LinkagePlanning; feedbackWindow?: FeedbackWindowSearch; requiredFields?: RequiredFieldSearch; reviewQuery?: ReviewQueryEvidence };
type Trial = {
  id: string; parent: string; artifact: unknown; evaluator: string; runtime?: string; suiteSha256: string;
  decision: Decision; developmentRuns: string[]; search?: Search;
};
type Feedback = { accepted: boolean; protectedPass: boolean };
export type Observation = {
  source: string; note: string; observedAt: number;
  baseline: Feedback; candidate?: Feedback; expected?: unknown; withdrawExpected?: true;
};
type Result = { status: "returned"; output: unknown; elapsedMs: number } | { status: "failed"; error: string; elapsedMs: number };
type Run = {
  id: string; releaseId: string; trialId: string | null; startedAt: number; evaluator: string; runtime?: string; input: unknown;
  inputSha256: string; baseline: Result; candidate?: Result; observation?: Observation; provenance?: SourceProvenance;
  corrections?: Observation[]; requestId?: string;
};
type Rescore = { trialId: string; evaluator: string; runtime?: string; suiteSha256: string; cases: SuiteCase[]; decision: Decision };
type UnsuccessfulSearch = Search & { id: string; parent: string; status: "no-candidate"; developmentRuns: string[] };
type Requalification = { releaseId: string; execution: ExecutionIdentity; checkedRuns: string[] };
export type Ledger = {
  schemaVersion: 1; objectId: string; domain: ImprovementDomain; cases: SuiteCase[];
  profile?: "production"; gate?: Gate;
  active: string; releases: Release[]; trials: Trial[]; runs: Run[]; rescores: Rescore[]; searches: UnsuccessfulSearch[];
  withdrawals?: { releaseId: string; correction: string; reason: string }[];
  invalidatedTrials?: string[];
  requalifications?: Requalification[];
  rollouts?: Rollout[];
};

export const governanceObjectId = "ta-workspace-governance";
const requestIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9:_.-]{0,127}$/u;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchesKeys(row: Record<string, unknown>, required: string[], optional: string[] = []) {
  return required.every((key) => Object.hasOwn(row, key))
    && Object.keys(row).every((key) => required.includes(key) || optional.includes(key));
}

function finiteJson(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => finiteJson(item, depth + 1));
  if (record(value)) return Object.values(value).every((item) => finiteJson(item, depth + 1));
  return value === null || typeof value === "string" || typeof value === "boolean";
}

function validCaseProvenance(value: unknown) {
  return validSourceProvenance(value) || (record(value) && matchesKeys(value, ["artifactSha256"])
    && typeof value.artifactSha256 === "string" && digestPattern.test(value.artifactSha256));
}

export async function readImprovementJson(path: string) {
  const bytes = await readFile(path);
  if (bytes.length > 2 * 1024 * 1024) throw new Error("Improvement input exceeds the JSON size limit.");
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!finiteJson(parsed)) throw new Error("Improvement input must be finite JSON.");
  return parsed;
}

export function parseCases(value: unknown): SuiteCase[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new Error("An improvement suite requires 1–100 cases.");
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (!record(entry) || !matchesKeys(entry, ["id", "input", "expected"], ["protected", "provenance"])
        || typeof entry.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/u.test(entry.id)
        || seen.has(entry.id) || (entry.protected !== undefined && typeof entry.protected !== "boolean")
        || (entry.provenance !== undefined && !validCaseProvenance(entry.provenance))
        || !finiteJson(entry.input) || !finiteJson(entry.expected)) throw new Error("Invalid or repeated improvement case.");
    seen.add(entry.id);
  }
  return value as SuiteCase[];
}

export function scoringImprovementCases(cases: SuiteCase[]) {
  return cases.map(({ provenance, ...scoringCase }) => scoringCase);
}

function parseGate(value: unknown): Gate | undefined {
  if (value === undefined) return undefined;
  if (!record(value) || !matchesKeys(value, ["minPairs", "minAgeMs"], ["feedbackBasis"])
      || (value.feedbackBasis !== undefined && value.feedbackBasis !== "exact-output")
      || !Number.isSafeInteger(value.minPairs) || Number(value.minPairs) < 1 || Number(value.minPairs) > 40
      || !Number.isSafeInteger(value.minAgeMs) || Number(value.minAgeMs) < 0 || Number(value.minAgeMs) > 31 * 86_400_000) {
    throw new Error("Invalid improvement outcome gate.");
  }
  return value as Gate;
}

function parseProfile(value: unknown, cases: SuiteCase[], gate?: Gate): Ledger["profile"] {
  if (value === undefined) return undefined;
  if (value !== "production") throw new Error("Invalid improvement profile.");
  if (!gate) throw new Error("The production improvement profile requires an outcome gate.");
  if (!cases.some(({ protected: guard }) => guard)) {
    throw new Error("The production improvement profile requires at least one protected case.");
  }
  return value;
}

export function validateLedger(value: unknown, objectId: string): asserts value is Ledger {
  if (!record(value) || value.schemaVersion !== 1 || value.objectId !== objectId
      || !isImprovementDomain(value.domain)
      || !Array.isArray(value.releases) || !Array.isArray(value.trials) || !Array.isArray(value.runs)
      || !Array.isArray(value.rescores) || !Array.isArray(value.searches)
      || !value.releases.some((release) => record(release) && release.id === value.active)) {
    throw new Error("Invalid improvement ledger or object identity.");
  }
  const cases = parseCases(value.cases);
  const gate = parseGate(value.gate);
  parseProfile(value.profile, cases, gate);
  if (value.withdrawals !== undefined && (!Array.isArray(value.withdrawals) || value.withdrawals.some((item) =>
      !record(item) || typeof item.releaseId !== "string" || typeof item.correction !== "string" || typeof item.reason !== "string"))
      || value.invalidatedTrials !== undefined && (!Array.isArray(value.invalidatedTrials)
        || value.invalidatedTrials.some((id) => typeof id !== "string"))) {
    throw new Error("Invalid improvement governance state.");
  }
  const releases = new Map<string, Record<string, unknown>>();
  for (const release of value.releases) {
    if (!record(release) || typeof release.id !== "string" || releases.has(release.id)
        || (releases.size === 0 ? release.parent !== null || release.trialId !== null
          : typeof release.parent !== "string" || !releases.has(release.parent) || typeof release.trialId !== "string")) {
      throw new Error("Invalid improvement release lineage.");
    }
    validateImprovementArtifact(value.domain, release.artifact);
    if (release.group !== undefined && (!record(release.group) || typeof release.group.id !== "string"
        || typeof release.group.round !== "string")
        || (release.execution !== undefined && !validExecutionIdentity(release.execution))
        || (release.seedChecksSha256 !== undefined && (release.parent !== null
          || typeof release.seedChecksSha256 !== "string" || !digestPattern.test(release.seedChecksSha256)))
        || (release.rolloutId !== undefined || release.qualificationSha256 !== undefined)
        && (release.parent === null || typeof release.rolloutId !== "string"
          || typeof release.qualificationSha256 !== "string" || !digestPattern.test(release.qualificationSha256))
        || release.qualificationRuns !== undefined
        && (!Array.isArray(release.qualificationRuns) || release.qualificationRuns.some((entry) => typeof entry !== "string"))) {
      throw new Error("Invalid improvement qualification lineage.");
    }
    releases.set(release.id, release);
  }
  const trials = new Map<string, Record<string, unknown>>();
  for (const trial of value.trials) {
    if (!record(trial) || typeof trial.id !== "string" || typeof trial.parent !== "string" || !releases.has(trial.parent)
        || trials.has(trial.id) || !validArchivedExecution(trial)
        || !Array.isArray(trial.developmentRuns) || trial.developmentRuns.some((id) => typeof id !== "string")
        || !record(trial.decision) || !["ready", "blocked", "invalid"].includes(String(trial.decision.status))) {
      throw new Error("Invalid improvement trial lineage.");
    }
    trials.set(trial.id, trial);
    validateCollectionSearch(trial.search);
    validateLinkageSearch(trial.search, value.domain, trial.developmentRuns);
    validateReviewedSearch(trial.search, value.domain, trial.developmentRuns);
    if (record(trial.search) && (trial.search.feedbackWindow || trial.search.requiredFields || trial.search.reviewQuery)
        && !(trial.search.attempts as SearchAttempt[]).some(a => a.valid && a.casesPassed > 0
          && a.artifactSha256 === digestImprovement(encodeImprovement(trial.artifact)))) throw new Error("Unscored reviewed candidate trial.");
  }
  for (const release of releases.values()) {
    if (release.parent === null) continue;
    const trial = trials.get(String(release.trialId));
    if (!trial || trial.parent !== release.parent || !record(trial.decision) || trial.decision.status !== "ready"
        || !isDeepStrictEqual(trial.artifact, release.artifact)) throw new Error("Improvement release lacks its approved trial.");
  }
  const runIds = new Set<string>();
  const requestIds = new Set<string>();
  for (const run of value.runs) {
    if (!record(run) || typeof run.id !== "string" || typeof run.releaseId !== "string" || !releases.has(run.releaseId)
        || runIds.has(run.id) || !validArchivedExecution(run) || !Number.isSafeInteger(run.startedAt) || !validResult(run.baseline)
        || !finiteJson(run.input) || run.inputSha256 !== inputIdentity(run.input)
        || (run.provenance !== undefined && !validSourceProvenance(run.provenance))
        || (run.trialId === null ? run.candidate !== undefined
          : typeof run.trialId !== "string" || trials.get(run.trialId)?.parent !== run.releaseId || !validResult(run.candidate))) {
      throw new Error("Invalid improvement run lineage or input digest.");
    }
    if (run.requestId !== undefined) {
      if (typeof run.requestId !== "string" || !requestIdPattern.test(run.requestId) || requestIds.has(run.requestId)) {
        throw new Error("Invalid or repeated improvement run request ID.");
      }
      requestIds.add(run.requestId);
    }
    if (run.corrections !== undefined && (!run.observation || !Array.isArray(run.corrections))) {
      throw new Error("An archived correction requires its original observation.");
    }
    let reviewedExactLabel = false;
    for (const observation of run.observation === undefined ? [] : [run.observation, ...(run.corrections as unknown[] ?? [])]) {
      if (!record(observation) || !Number.isSafeInteger(observation.observedAt)
          || Number(observation.observedAt) < Number(run.startedAt) + (gate?.minAgeMs ?? 0)) {
        throw new Error("Archived improvement feedback is immature or invalid.");
      }
      const baseline = parseArm(observation.baseline, run.baseline);
      const candidate = validResult(run.candidate) ? parseArm(observation.candidate, run.candidate) : undefined;
      if (Object.hasOwn(observation, "withdrawExpected") && (!reviewedExactLabel || observation.withdrawExpected !== true
          || Object.hasOwn(observation, "expected") || baseline.accepted || baseline.protectedPass
          || candidate?.accepted || candidate?.protectedPass)) throw new Error("Invalid archived exact-output label withdrawal.");
      if (Object.hasOwn(observation, "expected") && usesExactFeedback({ domain: value.domain, gate })) reviewedExactLabel = true;
      if (!candidate && observation.candidate !== undefined) throw new Error("Archived feedback has a candidate without a matching run arm.");
    }
    runIds.add(run.id);
  }
  const searchIds = new Set(trials.keys());
  for (const search of value.searches) {
    validateCollectionSearch(search, true);
    validateLinkageSearch(search, value.domain, search?.developmentRuns, true);
    validateReviewedSearch(search, value.domain, search?.developmentRuns, true);
    if (value.domain === "record-linkage") {
      if (!record(search) || typeof search.id !== "string" || !search.id || searchIds.has(search.id)
          || search.status !== "no-candidate" || typeof search.parent !== "string" || !releases.has(search.parent)
          || !Array.isArray(search.developmentRuns) || new Set(search.developmentRuns).size !== search.developmentRuns.length
          || search.developmentRuns.some((id: unknown) => typeof id !== "string" || !runIds.has(id))) {
        throw new Error("Invalid record-linkage search lineage.");
      }
      searchIds.add(search.id);
    } else if (search?.collection || search?.feedbackWindow || search?.requiredFields || search?.reviewQuery) {
      if (searchIds.has(search.id) || !releases.has(search.parent)
          || search.developmentRuns.some((id: string) => !runIds.has(id))) throw new Error("Invalid collection search lineage.");
      searchIds.add(search.id);
    }
  }
  for (const trial of value.trials) {
    if ((trial.search?.feedbackWindow || trial.search?.requiredFields || trial.search?.reviewQuery)
        && (new Set(trial.developmentRuns).size !== trial.developmentRuns.length || trial.developmentRuns.some((id: string) => !runIds.has(id)))) {
      throw new Error("Invalid reviewed trial development runs.");
    }
    if (value.domain === "record-linkage" && (new Set(trial.developmentRuns).size !== trial.developmentRuns.length
        || trial.developmentRuns.some((id: string) => !runIds.has(id)))) throw new Error("Invalid record-linkage trial development runs.");
    if (trial.search?.collection && (new Set(trial.developmentRuns).size !== trial.developmentRuns.length
        || trial.developmentRuns.length < trial.search.collection.caseCount || trial.developmentRuns.length > 100
        || trial.developmentRuns.some((id: string) => !runIds.has(id)))) throw new Error("Invalid collection trial development runs.");
  }
  const runs = new Map((value.runs as Run[]).map((run) => [run.id, run]));
  for (const entry of [...value.trials, ...value.searches]) {
    const origin = (entry?.search ?? entry)?.reviewQuery as ReviewQueryEvidence | undefined;
    if (!origin) continue;
    const run = runs.get(origin.runId);
    if (!run || run.releaseId !== entry.parent || run.trialId !== null
        || ![run.observation, ...(run.corrections ?? [])].some(review => review && Object.hasOwn(review, "expected")
          && inputIdentity(review.expected) === origin.expectedSha256)) throw new Error("Review query label is absent from its parent run.");
  }
  for (const release of releases.values()) {
    const trial = release.trialId === null ? undefined : trials.get(String(release.trialId));
    const qualificationRuns = release.qualificationRuns as string[] | undefined;
    if (qualificationRuns && (new Set(qualificationRuns).size !== qualificationRuns.length
        || qualificationRuns.some((id) => {
          const run = runs.get(id);
          return !run || !run.observation || run.trialId !== trial?.id || run.releaseId !== release.parent;
        }))) throw new Error("Invalid archived improvement qualification runs.");
    if (release.execution && trial && !matchesExecution(trial, release.execution as ExecutionIdentity)) {
      throw new Error("Improvement release execution does not match its approved trial.");
    }
  }
  if (value.requalifications !== undefined && (!Array.isArray(value.requalifications)
      || value.requalifications.some((item) => !record(item) || typeof item.releaseId !== "string"
        || !releases.has(item.releaseId) || !validExecutionIdentity(item.execution)
        || !Array.isArray(item.checkedRuns) || item.checkedRuns.some((id) => typeof id !== "string" || !runIds.has(id))))) {
    throw new Error("Invalid improvement requalification receipts.");
  }
  if ((value.withdrawals as Ledger["withdrawals"])?.some(({ releaseId }) => !releases.has(releaseId) || releaseId === value.active)) {
    throw new Error("Invalid active or withdrawn improvement release.");
  }
  validateRollouts(value.rollouts, value as unknown as Ledger);
}

function validResult(value: unknown): value is Result {
  return record(value) && typeof value.elapsedMs === "number" && Number.isFinite(value.elapsedMs) && value.elapsedMs >= 0
    && (value.status === "returned" ? finiteJson(value.output) : value.status === "failed" && typeof value.error === "string");
}

async function current(workspace: string, objectId: string): Promise<{ id: string; state: Ledger }> {
  const snapshot = await readImprovementStore(workspace, objectId);
  if (snapshot === undefined) throw new Error("This improvement object is not initialized.");
  const { id, state } = snapshot;
  validateLedger(state, objectId);
  return { id, state };
}

export { current as readImprovementLedger };

export function withdrawn(state: Ledger, releaseId: string) {
  return state.withdrawals?.some(({ releaseId: id }) => id === releaseId) ?? false;
}

function currentObservation(run: Run) {
  return run.corrections?.at(-1) ?? run.observation;
}

type FeedbackContract = Pick<Ledger, "domain" | "gate">;

function usesExactFeedback(state: FeedbackContract) {
  return state.domain === "data-quality" || state.gate?.feedbackBasis === "exact-output";
}

function hadExactLabel(state: FeedbackContract, run: Run) {
  return usesExactFeedback(state) && (!!run.observation && Object.hasOwn(run.observation, "expected")
    || !!run.corrections?.some(review => Object.hasOwn(review, "expected")));
}

export class ExactFeedbackConflictError extends Error {}

/** A corrected verdict supersedes its predecessor, but the decision to use exact labels persists. */
export function exactFeedbackConflict(state: FeedbackContract, run: Run, observation = currentObservation(run)) {
  if (!observation || observation.withdrawExpected || !usesExactFeedback(state)) return;
  if (!Object.hasOwn(observation, "expected")) {
    if (state.gate?.feedbackBasis === "exact-output" || hadExactLabel(state, run)) return `Exact-output feedback for run ${run.id} requires expected.`;
    return;
  }
  for (const name of ["baseline", "candidate"] as const) {
    const result = run[name];
    if (!result) continue;
    const matches = result.status === "returned" && isDeepStrictEqual(result.output, observation.expected);
    if (observation[name]?.accepted !== matches) {
      return `Exact-output feedback for run ${run.id} contradicts ${name}.accepted. Expected ${matches} from the recorded output.`;
    }
  }
}

function assertExactFeedback(state: FeedbackContract, run: Run, observation = currentObservation(run)) {
  const conflict = exactFeedbackConflict(state, run, observation);
  if (conflict) throw new ExactFeedbackConflictError(conflict);
}

function withdrawnFeedbackReason(id: string) {
  return `Exact-output feedback for run ${id} was withdrawn.`;
}

function assertUsableFeedback(state: FeedbackContract, run: Run) {
  if (currentObservation(run)?.withdrawExpected) throw new ExactFeedbackConflictError(withdrawnFeedbackReason(run.id));
  assertExactFeedback(state, run);
}

function feedbackIssues(state: Ledger) {
  const conflicts = new Map<string, string>();
  const withdrawals = new Set<string>();
  const blocked = new Map<string, string>();
  if (!usesExactFeedback(state)) return { conflicts, withdrawals, blocked };
  const legacyTrialIssue = new Map<string, string>();
  for (const run of state.runs) {
    if (currentObservation(run)?.withdrawExpected) withdrawals.add(run.id);
    else {
      const reason = exactFeedbackConflict(state, run);
      if (!reason) continue;
      conflicts.set(run.id, reason);
    }
    if (run.trialId) legacyTrialIssue.set(run.trialId, run.id);
  }
  if (conflicts.size || withdrawals.size) {
    const affected = (id: string) => conflicts.has(id) || withdrawals.has(id);
    const trials = new Map(state.trials.map(trial => [trial.id, trial]));
    for (const release of state.releases) {
      if (!release.trialId) continue;
      const runId = blocked.get(release.parent) ?? trials.get(release.trialId)?.developmentRuns.find(affected)
        ?? (release.qualificationRuns ? release.qualificationRuns.find(affected) : state.gate && legacyTrialIssue.get(release.trialId));
      if (runId) blocked.set(release.id, runId);
    }
  }
  return { conflicts, withdrawals, blocked };
}

function assertReleaseFeedback(state: Ledger, release: Release) {
  if (release.trialId === null || !usesExactFeedback(state)) return;
  const { conflicts, blocked } = feedbackIssues(state);
  const runId = blocked.get(release.id);
  if (runId) throw new ExactFeedbackConflictError((conflicts.get(runId) ?? withdrawnFeedbackReason(runId))
    + " Correct the recorded feedback before using this release.");
}

function activeRelease(state: Ledger): Release {
  return state.releases.find(({ id }) => id === state.active)!;
}

function findTrial(state: Ledger, trialId: string): Trial {
  const trial = state.trials.find(({ id }) => id === trialId);
  if (!trial) throw new Error("Unknown improvement trial.");
  return trial;
}

/** Digest of the evaluator implementation and the runtime that can execute archived trials. */
export async function evaluatorIdentity() {
  return (await improvementExecutionIdentity()).evaluator;
}

function validArchivedExecution(value: Record<string, unknown>) {
  return typeof value.evaluator === "string" && digestPattern.test(value.evaluator)
    && (value.runtime === undefined || (typeof value.runtime === "string" && digestPattern.test(value.runtime)));
}

function matchesExecution(value: { evaluator?: unknown; runtime?: unknown }, execution: ExecutionIdentity) {
  return value.evaluator === execution.evaluator && value.runtime === execution.runtime;
}

function releaseExecution(state: Ledger, release: Release) {
  return state.requalifications?.findLast(({ releaseId }) => releaseId === release.id)?.execution ?? release.execution;
}

function executionStatus(state: Ledger, release: Release, execution: ExecutionIdentity) {
  const binding = releaseExecution(state, release);
  return !binding ? "legacy" as const : matchesExecution(binding, execution) ? "compatible" as const : "mismatch" as const;
}

export async function assertImprovementReleaseRunnable(
  state: Ledger, release: Release, execution?: ExecutionIdentity,
) {
  assertReleaseFeedback(state, release);
  const status = executionStatus(state, release, execution ?? await improvementExecutionIdentity());
  if (status !== "compatible") throw new Error(status === "legacy"
    ? "Legacy improvement release needs explicit requalification before execution or restoration."
    : "The improvement release evaluator or runtime differs. Requalify the release explicitly before execution or restoration.");
}

function trialDecision(baseline: Check[], candidate: Check[], cases: SuiteCase[]): Decision {
  if ([baseline, candidate].some((checks) => checks.length !== cases.length
      || checks.some((check, index) => check.id !== cases[index].id
        || typeof check.passed !== "boolean" || check.protected !== Boolean(cases[index].protected)))) {
    throw new Error("Improvement evaluator returned inconsistent case identities.");
  }
  const gained = candidate.filter((check, index) => !baseline[index].passed && check.passed).map(({ id }) => id);
  const lost = candidate.filter((check, index) => baseline[index].passed && !check.passed).map(({ id }) => id);
  const failedProtected = candidate.filter(({ protected: guard, passed }) => guard && !passed).map(({ id }) => id);
  return { baseline, candidate, gained, lost, failedProtected,
    status: gained.length > 0 && lost.length === 0 && failedProtected.length === 0 ? "ready" : "blocked" };
}

async function scorePair(domain: ImprovementDomain, before: unknown, after: unknown, cases: SuiteCase[]) {
  let baseline: Check[] = [];
  try {
    const scoring = scoringImprovementCases(cases);
    baseline = (await evaluateImprovement(domain, before, scoring)).checks;
    const candidate = (await evaluateImprovement(domain, after, scoring)).checks;
    return trialDecision(baseline, candidate, cases);
  } catch (error) {
    return { baseline, candidate: [], gained: [], lost: [], failedProtected: [], status: "invalid" as const,
      diagnostic: (error instanceof Error ? error.message : String(error)).slice(0, 2048) };
  }
}

export function proposalContext(state: Ledger, includeAccepted = false) {
  const release = activeRelease(state);
  const cohorts = releaseCohorts(state, release);
  const development = state.runs.flatMap((run) => {
    const observation = currentObservation(run);
    if (!observation || observation.withdrawExpected || !cohorts.identified(run) || state.cases.some((entry) => cohorts.overlap(entry, run))) return [];
    const asCandidate = release.trialId !== null && run.trialId === release.trialId && run.candidate !== undefined;
    const outcome = asCandidate ? observation.candidate : run.releaseId === release.id ? observation.baseline : undefined;
    if (!outcome) return [];
    assertExactFeedback(state, run, observation);
    if (!includeAccepted && outcome.accepted && outcome.protectedPass) return [];
    return [{ runId: run.id, releaseId: release.id, inputSha256: run.inputSha256,
      input: run.input, output: asCandidate ? run.candidate : run.baseline,
      feedback: outcome, source: observation.source, note: observation.note,
      ...(run.provenance === undefined ? {} : { provenance: run.provenance }),
      ...(Object.hasOwn(observation, "expected") ? { expected: observation.expected } : {}),
      observedAt: observation.observedAt }];
  });
  return { objectId: state.objectId, domain: state.domain, release, development };
}

function assertProtectedSeedChecks(checks: Check[]) {
  const failed = checks.filter((check) => check.protected && !check.passed).map(({ id }) => id);
  if (failed.length) throw new Error(`The seed release failed protected cases: ${failed.join(", ")}.`);
}

export async function initializeImprovement(workspace: string, objectId: string, spec: unknown) {
  if (objectId === governanceObjectId) throw new Error("This improvement object ID is reserved.");
  const prior = await readImprovementStore(workspace, objectId);
  if (prior !== undefined) throw new Error("This improvement object is already initialized.");
  if (!record(spec) || !matchesKeys(spec, ["domain", "artifact", "cases"], ["gate", "profile"])
      || !isImprovementDomain(spec.domain)) throw new Error("Invalid improvement specification.");
  const { domain, artifact } = spec;
  validateImprovementArtifact(domain, artifact);
  const cases = parseCases(spec.cases);
  const gate = parseGate(spec.gate);
  const profile = parseProfile(spec.profile, cases, gate);
  const { checks } = await evaluateImprovement(domain, artifact, scoringImprovementCases(cases));
  assertProtectedSeedChecks(checks);
  const seed: Release = { id: randomUUID(), parent: null, artifact, trialId: null,
    execution: await improvementExecutionIdentity(), seedChecksSha256: inputIdentity(checks) };
  const state: Ledger = { schemaVersion: 1, objectId, domain, cases, ...(profile ? { profile } : {}), ...(gate ? { gate } : {}),
    active: seed.id, releases: [seed], trials: [], runs: [], rescores: [], searches: [] };
  const ledgerId = await writeImprovementStore(workspace, objectId, state);
  return { objectId, domain, ledgerId, release: seed, cases: cases.length, profile: profile ?? null, gate: gate ?? null };
}

export async function improvementStatus(workspace: string, objectId: string) {
  const { id, state } = await current(workspace, objectId);
  const execution = await improvementExecutionIdentity();
  const release = activeRelease(state);
  const { conflicts, withdrawals, blocked } = feedbackIssues(state);
  return { objectId, ledgerId: id, domain: state.domain, profile: state.profile ?? null, release,
    ...(conflicts.size && { feedbackConflicts: Array.from(conflicts, ([runId, reason]) => ({ runId, reason })) }),
    ...(withdrawals.size && { withdrawnFeedbackRuns: [...withdrawals] }),
    ...(blocked.size && { blockedByFeedback: [...blocked.keys()] }),
    executionStatus: executionStatus(state, release, execution),
    qualifiedExecution: releaseExecution(state, release) ?? null, currentExecution: execution,
    releases: state.releases.map((entry) => ({ id: entry.id, parent: entry.parent, trialId: entry.trialId, group: entry.group,
      withdrawn: withdrawn(state, entry.id), executionStatus: executionStatus(state, entry, execution) })),
    trials: state.trials.map(({ id, parent, decision, developmentRuns }) => ({ id, parent, status: decision.status, developmentRuns })),
    runs: state.runs.map(({ id, releaseId, trialId, evaluator, inputSha256, baseline, candidate, observation }) => ({
      id, releaseId, trialId, evaluator, inputSha256, baseline: baseline.status, candidate: candidate?.status,
      feedbackRecorded: observation !== undefined,
    })), withdrawals: state.withdrawals ?? [], invalidatedTrials: state.invalidatedTrials ?? [],
    rescores: state.rescores.length, unsuccessfulSearches: state.searches, gate: state.gate ?? null };
}

export async function nextImprovement(workspace: string, objectId: string) {
  return proposalContext((await current(workspace, objectId)).state);
}

export async function trialImprovement(workspace: string, objectId: string, plan: unknown) {
  const { id, state } = await current(workspace, objectId);
  const context = proposalContext(state);
  if (!record(plan) || !matchesKeys(plan, ["parent", "artifact", "developmentRuns"])
      || plan.parent !== context.release.id || !Array.isArray(plan.developmentRuns)
      || !isDeepStrictEqual(plan.developmentRuns, context.development.map(({ runId }) => runId))) {
    throw new Error("Candidate must bind the current parent release and development feedback from improvement-next.");
  }
  validateImprovementArtifact(state.domain, plan.artifact);
  if (isDeepStrictEqual(plan.artifact, context.release.artifact)) throw new Error("Candidate artifact equals the active release.");
  return registerTrial(workspace, objectId, id, state, plan.artifact, plan.developmentRuns as string[]);
}

function trialCohorts(state: Ledger, parent: Release, artifact: unknown, search?: Search) {
  return search?.reviewQuery || search?.requiredFields
    ? reviewedCohorts(state, parent, [artifact]) : releaseCohorts(state, parent, [artifact]);
}

function assertDevelopmentScope(state: Ledger, parent: Release, artifact: unknown, developmentRuns: string[], search?: Search) {
  if (developmentRuns.length && usesExactFeedback(state)) {
    const ids = new Set(developmentRuns);
    for (const run of state.runs) if (ids.has(run.id)) assertUsableFeedback(state, run);
  }
  if (!developmentRuns.length || (state.domain !== "record-linkage" && !search?.reviewQuery && !search?.requiredFields)) return;
  const cohorts = trialCohorts(state, parent, artifact, search);
  const byId = new Map(state.runs.map(run => [run.id, run]));
  for (const id of developmentRuns) {
    const run = byId.get(id);
    if (!run || !cohorts.identified(run) || state.cases.some(entry => cohorts.overlap(entry, run))) {
      throw new Error("Development and suite must use independent sources under both trial policies.");
    }
  }
}

async function registerTrial(workspace: string, objectId: string, id: string, state: Ledger,
  artifact: unknown, developmentRuns: string[], search?: Trial["search"],
) {
  const parent = activeRelease(state);
  assertDevelopmentScope(state, parent, artifact, developmentRuns, search);
  const execution = await improvementExecutionIdentity();
  await assertImprovementReleaseRunnable(state, parent, execution);
  const trial: Trial = { id: randomUUID(), parent: parent.id, artifact,
    ...execution, suiteSha256: digestImprovement(encodeImprovement(state.cases)),
    decision: await scorePair(state.domain, parent.artifact, artifact, state.cases),
    developmentRuns, ...(search ? { search } : {}) };
  state.trials.push(trial);
  await writeImprovementStore(workspace, objectId, state, id);
  return { objectId, ...trial, status: trial.decision.status };
}

export async function proposeImprovement(workspace: string, objectId: string, packet: unknown,
  generation?: { method: string; contextSha256: string; edits?: CollectionSearch["edits"]; training?: CollectionTraining;
    linkage?: LinkagePlanning; feedbackWindow?: FeedbackWindowSearch; requiredFields?: RequiredFieldSearch;
    reviewQuery?: ReviewQueryEvidence; includeAccepted?: boolean; expectedLedgerId?: string },
) {
  const { id, state } = await current(workspace, objectId);
  if (generation?.expectedLedgerId !== undefined && generation.expectedLedgerId !== id) {
    throw new Error("The improvement ledger changed during proposal generation.");
  }
  const context = proposalContext(state, generation?.includeAccepted);
  await assertImprovementReleaseRunnable(state, context.release);
  const method = generation?.method;
  if (generation && generation.contextSha256 !== inputIdentity(context.development)) {
    throw new Error("Development feedback changed during proposal generation.");
  }
  if (!record(packet) || !matchesKeys(packet, ["parent", "budget", "candidates"])
      || packet.parent !== context.release.id || !Array.isArray(packet.candidates)
      || !Number.isSafeInteger(packet.budget) || Number(packet.budget) < 1 || Number(packet.budget) > 10
      || (method === undefined && packet.candidates.length < 1) || packet.candidates.length > 30) {
    throw new Error("Invalid or stale improvement candidate pool.");
  }
  const examples = context.development.filter((entry) => Object.hasOwn(entry, "expected"));
  if (examples.length === 0 && method === undefined) throw new Error("Candidate search requires corrected development feedback for the active release.");
  const distinct: typeof examples = [];
  for (const example of examples) {
    // Related summaries may describe different requested edits while sharing source records.
    const prior = distinct.find((entry) => state.domain === "record-linkage"
      ? entry.inputSha256 === example.inputSha256 : sameImprovementCohort(entry, example, state.domain));
    if (prior && !isDeepStrictEqual(prior.expected, example.expected)) {
      throw new Error("Development corrections disagree on the same input.");
    }
    if (!prior) distinct.push(example);
  }
  const cases = distinct.map((entry) => ({ id: entry.runId, input: entry.input, expected: entry.expected }));
  if (cases.length > 100) throw new Error("Development correction count exceeds the candidate search budget.");
  const attempts: SearchAttempt[] = [];
  let selected: { artifact: unknown; passed: number } | undefined;
  const seen = new Set<string>();
  const budget = Number(packet.budget);
  for (const artifact of packet.candidates) {
    const artifactSha256 = digestImprovement(encodeImprovement(artifact));
    if (seen.has(artifactSha256) || isDeepStrictEqual(artifact, context.release.artifact)) continue;
    seen.add(artifactSha256);
    const start = performance.now();
    let casesPassed = 0;
    let valid = false;
    try {
      const result = await evaluateImprovement(state.domain, artifact, cases);
      casesPassed = result.checks.filter(({ passed }) => passed).length;
      valid = true;
      const fitsReviews = !generation?.reviewQuery || casesPassed === cases.length;
      if (fitsReviews && casesPassed > (selected?.passed ?? 0)) selected = { artifact, passed: casesPassed };
    } catch {
      // Invalid candidates consume the same attempt budget as candidates with usable outputs.
    }
    attempts.push({ artifactSha256, casesPassed, elapsedMs: performance.now() - start, valid });
    if (attempts.length === budget) break;
  }
  const developmentRuns = examples.map(({ runId }) => runId);
  const searchEvidence: Search = { budget, attempts, ...(method && { method }) };
  if (generation?.feedbackWindow) {
    searchEvidence.feedbackWindow = generation.feedbackWindow;
    validateReviewedSearch(searchEvidence, state.domain, developmentRuns);
  }
  if (generation?.requiredFields) {
    searchEvidence.requiredFields = generation.requiredFields;
    validateReviewedSearch(searchEvidence, state.domain, developmentRuns);
  }
  if (generation?.reviewQuery) {
    searchEvidence.reviewQuery = generation.reviewQuery;
    validateReviewedSearch(searchEvidence, state.domain, developmentRuns);
  }
  if (generation?.linkage) {
    searchEvidence.linkage = generation.linkage;
    validateLinkageSearch(searchEvidence, state.domain, developmentRuns);
  }
  if (generation?.edits) {
    searchEvidence.collection = { edits: generation.edits, feedbackSha256: collectionFeedbackDigest(examples), caseCount: cases.length,
      ...(generation.training && { training: generation.training }) };
    validateCollectionSearch(searchEvidence);
  }
  if (!selected) {
    const search: UnsuccessfulSearch = { id: randomUUID(), parent: context.release.id,
      status: "no-candidate", developmentRuns, ...searchEvidence };
    state.searches.push(search);
    await writeImprovementStore(workspace, objectId, state, id);
    return { objectId, ...search };
  }
  return registerTrial(workspace, objectId, id, state, selected.artifact, developmentRuns, searchEvidence);
}

export async function proposeGeneratedImprovement(workspace: string, objectId: string, budget: number, learnFrom?: string[],
  mode?: "feedback-window") {
  const { state } = await current(workspace, objectId);
  const context = proposalContext(state);
  if (mode && state.domain !== "coding") throw new Error("Feedback window search requires a coding object.");
  if (learnFrom && state.domain !== "coding") throw new Error("Learned collection proposals require a coding object.");
  const guided = mode === "feedback-window" ? await import("./feedback-window.ts") : undefined;
  const training = learnFrom ? await learnCollectionSearch(workspace, learnFrom, [...state.cases, ...context.development],
    guided?.feedbackWindowDefaultOrder) : undefined;
  if (guided) {
    await assertImprovementReleaseRunnable(state, context.release);
    const { feedbackWindowMethod: method, proposeFeedbackWindows } = guided;
    const examples = context.development.filter(example => Object.hasOwn(example, "expected"));
    if (examples.length > 100) throw new Error("Development correction count exceeds the candidate generation budget.");
    const { candidates, planning } = await proposeFeedbackWindows(context.release.artifact as { source: string; entrypoint: string },
      examples, budget, training?.ranking.map(entry => entry.kind));
    const feedbackWindow = { planning, feedbackSha256: collectionFeedbackDigest(examples), ...(training && { training }) };
    const result = await proposeImprovement(workspace, objectId, { parent: context.release.id, budget, candidates },
      { method, contextSha256: inputIdentity(context.development), feedbackWindow });
    return { ...result, generation: { method, developmentRuns: examples.map(example => example.runId), candidates: candidates.length } };
  }
  const { generateImprovementCandidates } = await import("./improvement-generate.ts");
  const { parent, candidates, method, developmentRuns, edits, linkage } = generateImprovementCandidates(context, budget, training?.ranking.map((s) => s.kind));
  const result = await proposeImprovement(workspace, objectId, { parent, budget, candidates },
    { method, contextSha256: inputIdentity(context.development), edits, training, linkage });
  return { ...result, generation: { method, developmentRuns, candidates: candidates.length } };
}

async function execute(domain: ImprovementDomain, artifact: unknown, input: unknown, signal?: AbortSignal): Promise<Result> {
  const start = performance.now();
  try {
    const output = await executeImprovement(domain, artifact, input, { signal });
    if (!finiteJson(output)) throw new Error("Improvement operation returned a value outside JSON.");
    return { status: "returned", output, elapsedMs: performance.now() - start };
  } catch (error) {
    return { status: "failed", error: (error instanceof Error ? error.message : String(error)).slice(0, 2048),
      elapsedMs: performance.now() - start };
  }
}

function runReceipt(state: Ledger, run: Run) {
  const { observation, corrections, ...receipt } = run;
  return { objectId: state.objectId, ...receipt, earliestFeedbackAt: run.startedAt + (state.gate?.minAgeMs ?? 0) };
}

export async function runImprovement(workspace: string, objectId: string, input: unknown, trialId?: string,
  provenance?: SourceProvenance, requestId?: string,
) {
  if (!finiteJson(input)) throw new Error("Improvement runs require finite JSON input.");
  if (requestId !== undefined && (typeof requestId !== "string" || !requestIdPattern.test(requestId))) {
    throw new Error("Invalid improvement run request ID.");
  }
  const inputSha256 = inputIdentity(input);
  function existingRun(state: Ledger) {
    if (requestId === undefined) return;
    const run = state.runs.find((entry) => entry.requestId === requestId);
    if (!run) return;
    if (run.inputSha256 !== inputSha256 || run.trialId !== (trialId ?? null) || !isDeepStrictEqual(run.provenance, provenance)) {
      throw new Error("This improvement run request ID is already bound to a different input, trial or provenance.");
    }
    return runReceipt(state, run);
  }

  const { id, state } = await current(workspace, objectId);
  const existing = existingRun(state);
  if (existing) return existing;
  if (provenance !== undefined && (state.domain !== "coding" || !validSourceProvenance(provenance))) {
    throw new Error("Verified artifact evidence requires a coding object and valid source provenance.");
  }
  const release = activeRelease(state);
  const execution = await improvementExecutionIdentity();
  await assertImprovementReleaseRunnable(state, release, execution);
  const trial = trialId === undefined ? undefined : findTrial(state, trialId);
  if (trial && (trial.parent !== release.id || state.invalidatedTrials?.includes(trial.id)
      || trial.decision.status !== "ready" || !matchesExecution(trial, execution))) {
    throw new Error("Shadow trial must be eligible under the current evaluator and active parent.");
  }
  const startedAt = Date.now();
  const baseline = await execute(state.domain, release.artifact, input);
  const candidate = trial === undefined ? undefined : await execute(state.domain, trial.artifact, input);
  const run: Run = { id: randomUUID(), releaseId: release.id, trialId: trialId ?? null, startedAt,
    ...execution, input, inputSha256, baseline, ...(candidate === undefined ? {} : { candidate }),
    ...(provenance === undefined ? {} : { provenance }), ...(requestId === undefined ? {} : { requestId }) };
  state.runs.push(run);
  try {
    await writeImprovementStore(workspace, objectId, state, id);
  } catch (error) {
    if (requestId !== undefined) {
      // A competing writer may have locked the ref but still be publishing the same receipt.
      for (const pause of [0, 25, 75]) {
        if (pause) await delay(pause);
        const saved = await current(workspace, objectId);
        const winner = existingRun(saved.state);
        if (winner) return winner;
        if (saved.id !== id) break;
      }
    }
    throw error;
  }
  return runReceipt(state, run);
}

function parseArm(value: unknown, result: Result): Feedback {
  if (!record(value) || !matchesKeys(value, ["accepted", "protectedPass"])
      || typeof value.accepted !== "boolean" || typeof value.protectedPass !== "boolean"
      || (result.status === "failed" && (value.accepted || value.protectedPass))) {
    throw new Error("Invalid improvement outcome for this run arm.");
  }
  return { accepted: value.accepted, protectedPass: value.protectedPass };
}

export function makeObservation(run: Run, outcome: unknown, state: FeedbackContract): Observation {
  const observedAt = Date.now();
  if (observedAt < run.startedAt + (state.gate?.minAgeMs ?? 0)) throw new Error("Improvement feedback is not mature yet.");
  if (!record(outcome) || typeof outcome.source !== "string" || !outcome.source.trim() || outcome.source.length > 256
      || (outcome.note !== undefined && (typeof outcome.note !== "string" || outcome.note.length > 4096))
      || (Object.hasOwn(outcome, "expected") && !finiteJson(outcome.expected))) {
    throw new Error("Invalid improvement outcome or provenance.");
  }
  const provenance = { source: outcome.source, note: outcome.note as string ?? "", observedAt };
  if (Object.hasOwn(outcome, "withdrawExpected")) {
    if (outcome.withdrawExpected !== true || !matchesKeys(outcome, ["source", "withdrawExpected"], ["note"])
        || !hadExactLabel(state, run)) throw new Error("Invalid label withdrawal. Use a correction on a previously labelled exact-output run.");
    const excluded = { accepted: false, protectedPass: false };
    return { ...provenance, withdrawExpected: true, baseline: excluded, ...(run.candidate && { candidate: excluded }) };
  }
  if (!matchesKeys(outcome, run.candidate ? ["baseline", "source", "candidate"] : ["baseline", "source"], ["note", "expected"])) {
    throw new Error("Invalid improvement outcome or provenance.");
  }
  // Compare exactly what the ledger will retain, including nested signed zeros in JSON numbers.
  const label = Object.hasOwn(outcome, "expected")
    ? { expected: usesExactFeedback(state) ? JSON.parse(JSON.stringify(outcome.expected)) : outcome.expected } : {};
  const observation = { ...provenance, ...label,
    baseline: parseArm(outcome.baseline, run.baseline),
    ...(run.candidate ? { candidate: parseArm(outcome.candidate, run.candidate) } : {}) };
  assertExactFeedback(state, run, observation);
  return observation;
}

export async function observeImprovement(workspace: string, objectId: string, runId: string, outcome: unknown) {
  const { id, state } = await current(workspace, objectId);
  const run = state.runs.find((entry) => entry.id === runId);
  if (!run) throw new Error("Unknown improvement run.");
  if (run.observation) throw new Error("Improvement feedback is already recorded for this run.");
  const observation = makeObservation(run, outcome, state);
  run.observation = observation;
  await writeImprovementStore(workspace, objectId, state, id);
  return { objectId, runId, releaseId: run.releaseId, trialId: run.trialId, observation };
}


function qualificationRuns(state: Ledger, release: Release, runs = new Map(state.runs.map((run) => [run.id, run]))) {
  if (!state.gate || release.trialId === null) return [];
  if (!release.qualificationRuns?.length) {
    throw new Error("The historical release lacks archived independent qualification runs.");
  }
  return release.qualificationRuns.map((id) => runs.get(id)!);
}

function verifyMatchedFeedback(state: Ledger, trial: Trial, runs: Run[], prior: Run[]) {
  if (!state.gate) return [];
  for (const run of runs) assertUsableFeedback(state, run);
  const development = new Set(trial.developmentRuns);
  const reserved: CohortInput[] = [...state.cases, ...prior,
    ...state.runs.filter(({ id }) => development.has(id))];
  const parent = state.releases.find(({ id }) => id === trial.parent)!;
  const source = trialCohorts(state, parent, trial.artifact, trial.search);
  const independent = runs.filter(run => source.identified(run) && !reserved.some(entry => source.overlap(entry, run)));
  const cohorts: Run[] = [];
  for (const run of independent) {
    if (!cohorts.some((entry) => source.overlap(entry, run))) cohorts.push(run);
    if (cohorts.length === state.gate.minPairs) break;
  }
  if (cohorts.length < state.gate.minPairs || runs.some((run) => !currentObservation(run)?.candidate)) {
    throw new Error("Mature matched feedback on independent inputs is required before promotion or requalification.");
  }
  if (!independent.some((run) => !currentObservation(run)!.baseline.accepted && currentObservation(run)!.candidate!.accepted)
      || runs.some((run) => {
        const { baseline, candidate } = currentObservation(run)!;
        return !candidate!.protectedPass || (baseline.accepted && !candidate!.accepted);
      })) {
    throw new Error("Matched feedback did not improve accepted outcomes while protecting existing results.");
  }
  return independent;
}

function historicalQualifications(state: Ledger, line: Release[]) {
  const runs = new Map(state.runs.map((run) => [run.id, run]));
  const trials = new Map(state.trials.map((trial) => [trial.id, trial]));
  const prior: Run[] = [];
  const repairs: Run[] = [];
  for (const release of line) {
    if (!state.gate || release.trialId === null) continue;
    const qualified = qualificationRuns(state, release, runs);
    const independent = verifyMatchedFeedback(state, trials.get(release.trialId)!, qualified, prior);
    repairs.push(...independent.filter((run) => {
      const observation = currentObservation(run)!;
      return !observation.baseline.accepted && observation.candidate!.accepted;
    }));
    prior.push(...qualified);
  }
  return { prior, repairs };
}

async function assertHistoricalRepairs(state: Ledger, artifact: unknown, repairs: Run[], signal: AbortSignal) {
  for (const run of repairs) {
    const repeated = await execute(state.domain, artifact, run.input, signal);
    if (run.candidate?.status !== "returned" || repeated.status !== "returned"
        || !isDeepStrictEqual(run.candidate.output, repeated.output)) {
      throw new Error(`Candidate or release regresses an independently accepted historical repair (${run.id}).`);
    }
  }
}

export async function eligibleImprovementTrial(state: Ledger, trialId: string, execution: ExecutionIdentity) {
  const before = activeRelease(state);
  const trial = findTrial(state, trialId);
  if (usesExactFeedback(state)) {
    const development = new Set(trial.developmentRuns);
    for (const run of state.runs) {
      if (development.has(run.id)) assertUsableFeedback(state, run);
      else if (run.trialId === trial.id) assertExactFeedback(state, run);
    }
  }
  await assertImprovementReleaseRunnable(state, before, execution);
  if (trial.parent !== before.id || state.invalidatedTrials?.includes(trial.id)
      || trial.decision.status !== "ready" || !matchesExecution(trial, execution)
      || trial.suiteSha256 !== digestImprovement(encodeImprovement(state.cases))) {
    throw new Error("Improvement trial is blocked, stale or bound to a different evaluator or runtime.");
  }
  if (state.releases.some((release) => release.trialId === trial.id)) {
    throw new Error("This trial has already been promoted. Restore the approved successor instead.");
  }
  assertDevelopmentScope(state, before, trial.artifact, trial.developmentRuns, trial.search);
  return { before, trial };
}

export async function qualifyImprovementRelease(state: Ledger, trialId: string, group?: NonNullable<Release["group"]>) {
  const execution = await improvementExecutionIdentity();
  const membership = state.releases.find(({ group }) => group !== undefined)?.group;
  if (membership && membership.id !== group?.id) {
    throw new Error("An active group member must be promoted with its group.");
  }
  const { before, trial } = await eligibleImprovementTrial(state, trialId, execution);
  const rechecked = await scorePair(state.domain, before.artifact, trial.artifact, state.cases);
  if (!isDeepStrictEqual(trial.decision, rechecked)) throw new Error("Improvement trial did not reproduce.");
  const { prior, repairs } = historicalQualifications(state, improvementLineage(state, before));
  const runs = state.gate ? state.runs.filter((run) => run.trialId === trial.id && matchesExecution(run, execution)
    && !currentObservation(run)?.withdrawExpected) : [];
  verifyMatchedFeedback(state, trial, runs, prior);
  const signal = AbortSignal.timeout(45_000);
  let qualification: Pick<Release, "rolloutId" | "qualificationSha256"> = {};
  if (state.profile === "production") {
    const rollout = state.rollouts?.at(-1);
    if (!rollout || rollout.trialId !== trialId) throw new Error("Production promotion requires a staged improvement rollout.");
    const health = rolloutHealth(state, rollout, execution);
    if (health.phase !== "shadow" || health.status !== "ready") {
      throw new Error(`The improvement rollout is not ready (${health.phase}, ${health.reasons.join(", ")}).`);
    }
    const shadowIds = new Set(rollout.attempts.map((attempt) => attempt.outcome?.runId));
    verifyMatchedFeedback(state, trial, runs.filter(({ id }) => shadowIds.has(id)), prior);
    for (const run of runs) await reproduceQualifiedRun(state, before, trial, run, signal);
    qualification = { rolloutId: rollout.id, qualificationSha256: inputIdentity({
      objectId: state.objectId, parent: before.id, trial, rollout, execution, gate: state.gate, runs,
    }) };
  }
  await assertHistoricalRepairs(state, trial.artifact, repairs, signal);
  if (qualification.rolloutId && rolloutHealth(state, state.rollouts!.at(-1)!, execution).status !== "ready") {
    throw new Error("The improvement rollout expired during qualification.");
  }
  return { id: randomUUID(), parent: before.id, artifact: trial.artifact, trialId, execution,
    qualificationRuns: runs.map(({ id }) => id), ...qualification, ...(group ? { group } : {}) } satisfies Release;
}

async function reproduceQualifiedRun(state: Ledger, release: Release, trial: Trial, receipt: Run, signal: AbortSignal) {
  signal.throwIfAborted();
  const baseline = await execute(state.domain, release.artifact, receipt.input, signal);
  const candidate = await execute(state.domain, trial.artifact, receipt.input, signal);
  if (!sameResult(receipt.baseline, baseline) || !sameResult(receipt.candidate, candidate)) {
    throw new Error(`Archived improvement qualification did not reproduce (${receipt.id}).`);
  }
}

export async function prepareImprovementRequalification(state: Ledger, release: Release): Promise<Requalification> {
  if (withdrawn(state, release.id)) throw new Error("Requalification requires an approved improvement release.");
  assertReleaseFeedback(state, release);
  const execution = await improvementExecutionIdentity();
  const existing = state.requalifications?.findLast(({ releaseId }) => releaseId === release.id);
  if (existing && matchesExecution(existing.execution, execution)) return existing;
  const line = improvementLineage(state, release);
  const { prior, repairs } = historicalQualifications(state, line);
  const signal = AbortSignal.timeout(45_000);
  if (release.trialId === null) {
    const { checks } = await evaluateImprovement(state.domain, release.artifact, scoringImprovementCases(state.cases), { signal });
    assertProtectedSeedChecks(checks);
    if (release.seedChecksSha256 && inputIdentity(checks) !== release.seedChecksSha256) {
      throw new Error("The seed release did not reproduce its archived suite results.");
    }
  } else {
    const trial = findTrial(state, release.trialId);
    const before = line.at(-2)!;
    assertDevelopmentScope(state, before, trial.artifact, trial.developmentRuns, trial.search);
    const decision = await scorePair(state.domain, before.artifact, release.artifact, state.cases);
    if (trial.suiteSha256 !== digestImprovement(encodeImprovement(state.cases)) || !isDeepStrictEqual(decision, trial.decision)) {
      throw new Error("The archived improvement decision did not reproduce.");
    }
    for (const run of prior.filter((entry) => entry.trialId === trial.id)) {
      await reproduceQualifiedRun(state, before, trial, run, signal);
    }
    await assertHistoricalRepairs(state, release.artifact, repairs, signal);
  }
  return { releaseId: release.id, execution, checkedRuns: prior.map(({ id }) => id) };
}

export async function requalifyImprovement(workspace: string, objectId: string, target?: string) {
  const { id, state } = await current(workspace, objectId);
  const release = target === undefined ? activeRelease(state) : state.releases.find((entry) => entry.id === target);
  if (!release) throw new Error("Requalification requires an approved improvement release.");
  if (release.group) throw new Error("A group release must be requalified with its group.");
  const qualification = await prepareImprovementRequalification(state, release);
  if (state.requalifications?.includes(qualification)) return { objectId, ledgerId: id, release, qualification };
  (state.requalifications ??= []).push(qualification);
  const ledgerId = await writeImprovementStore(workspace, objectId, state, id);
  return { objectId, ledgerId, release, qualification };
}

export async function promoteImprovement(workspace: string, objectId: string, trialId: string) {
  const { id, state } = await current(workspace, objectId);
  const active = activeRelease(state);
  if (active.trialId === trialId && !active.group) {
    await assertImprovementReleaseRunnable(state, active);
    return { objectId, ledgerId: id, release: active };
  }
  const release = await qualifyImprovementRelease(state, trialId);
  state.releases.push(release);
  state.active = release.id;
  const ledgerId = await writeImprovementStore(workspace, objectId, state, id);
  return { objectId, ledgerId, release };
}

export async function switchImprovement(workspace: string, objectId: string, target?: string) {
  const { id, state } = await current(workspace, objectId);
  const before = activeRelease(state);
  if (target === before.id && !state.releases.some(({ group }) => group)) {
    await assertImprovementReleaseRunnable(state, before);
    return { objectId, ledgerId: id, release: before };
  }
  const destination = state.releases.find((release) => release.id === (target ?? before.parent));
  if (destination === undefined || (target !== undefined && destination.parent !== before.id)) {
    throw new Error("Switch requires the active parent or an approved direct successor.");
  }
  if (withdrawn(state, destination.id)) throw new Error("This improvement release was withdrawn.");
  if (state.releases.some(({ group }) => group)) throw new Error("Switch these releases through the group rollback or restore command.");
  await assertImprovementReleaseRunnable(state, destination);
  pausePendingRollout(state);
  state.active = destination.id;
  const ledgerId = await writeImprovementStore(workspace, objectId, state, id);
  return { objectId, ledgerId, release: destination };
}

export async function rescoreImprovement(workspace: string, objectId: string, trialId: string, replacement: unknown) {
  const { id, state } = await current(workspace, objectId);
  const trial = findTrial(state, trialId);
  const before = state.releases.find((release) => release.id === trial.parent)!;
  const cases = parseCases(replacement);
  const frozenInputs = (suite: SuiteCase[]) => suite.map(({ id, input, provenance }) => ({ id, input, provenance }));
  if (!isDeepStrictEqual(frozenInputs(state.cases), frozenInputs(cases))) {
    throw new Error("Rescoring must preserve both arms' frozen case identities and inputs.");
  }
  const rescore = { trialId, ...await improvementExecutionIdentity(), suiteSha256: digestImprovement(encodeImprovement(cases)),
    cases, decision: await scorePair(state.domain, before.artifact, trial.artifact, cases) };
  state.rescores.push(rescore);
  await writeImprovementStore(workspace, objectId, state, id);
  return { objectId, ...rescore };
}

export async function exportImprovement(workspace: string, objectId: string, path: string) {
  await current(workspace, objectId);
  return exportImprovementStore(workspace, objectId, path);
}

export async function importImprovement(workspace: string, objectId: string, path: string, expectedDigest: string) {
  const { ledgerId, state } = await importImprovementStore(workspace, objectId, path, expectedDigest,
    (state) => {
      validateLedger(state, objectId);
      if (state.releases.some(({ group }) => group)) {
        throw new Error("Group history requires restoring the complete workspace governance refs.");
      }
    });
  validateLedger(state, objectId);
  return { objectId, ledgerId, release: activeRelease(state) };
}

export async function replayImprovement(workspace: string, objectId: string, runId: string) {
  const { state } = await current(workspace, objectId);
  const receipt = state.runs.find((run) => run.id === runId);
  if (!receipt) throw new Error("Unknown improvement run.");
  if (!matchesExecution(receipt, await improvementExecutionIdentity()) || receipt.inputSha256 !== inputIdentity(receipt.input)) {
    throw new Error("Run input, evaluator or runtime differs from the archived improvement receipt.");
  }
  const release = state.releases.find(({ id }) => id === receipt.releaseId)!;
  const trial = receipt.trialId === null ? undefined : findTrial(state, receipt.trialId);
  const baseline = await execute(state.domain, release.artifact, receipt.input);
  const candidate = trial === undefined ? undefined : await execute(state.domain, trial.artifact, receipt.input);
  if (!sameResult(receipt.baseline, baseline) || !sameResult(receipt.candidate, candidate)) {
    throw new Error("The archived improvement outputs did not reproduce.");
  }
  return { objectId, reproduced: true, receipt };
}

function sameResult(original: Result | undefined, repeated: Result | undefined) {
  if (original?.status === "returned" && repeated?.status === "returned") return isDeepStrictEqual(original.output, repeated.output);
  if (original?.status === "failed" && repeated?.status === "failed") return original.error === repeated.error;
  return original === undefined && repeated === undefined;
}
