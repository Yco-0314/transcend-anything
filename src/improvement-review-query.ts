import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { validateImprovementArtifact, validateImprovementCases } from "./improvement-domains.ts";
import { digestPattern, improvementExecutionIdentity, inputIdentity, reviewedCohorts } from "./improvement-identity.ts";
import { digestImprovement, encodeImprovement, gitImprovementStore, improvementStoreRef, readImprovementStoreState } from "./improvement-store.ts";
import { assertImprovementReleaseRunnable, proposalContext, proposeImprovement, readImprovementLedger, validateLedger, type Ledger } from "./improvement.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { selectReviewQuery, type ReviewQueryResult } from "./review-query-engine.ts";
import { decodeUniqueJson } from "./workflow-notice-json.ts";

type Candidate = { id: string; artifact: unknown };
type PoolRow = { id: string; input: unknown; cost: number };
type Manifest = { candidates: Candidate[]; pool: PoolRow[]; maxExecutions: number };
type Receipt = { schemaVersion: 1; objectId: string; ledgerId: string; reportSha256: string; manifestSha256: string; sampleSha256: string | null };
const dataLimit = 2 * 1024 * 1024;
const reportLimit = 128 * 1024;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;

function shape(value: unknown, fields: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === fields.length
    && fields.every(field => Object.hasOwn(value, field));
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function hash(value: unknown): value is string {
  return typeof value === "string" && digestPattern.test(value);
}

function parseManifest(raw: Buffer): Manifest {
  const value = decodeUniqueJson(raw, "query manifest");
  if (!shape(value, ["schemaVersion", "candidates", "pool", "maxExecutions"]) || value.schemaVersion !== 1
      || !Array.isArray(value.candidates) || value.candidates.length < 1 || value.candidates.length > 15
      || !Array.isArray(value.pool) || value.pool.length < 1 || value.pool.length > 64 || !integer(value.maxExecutions, 1, 512)) {
    throw new Error("A query manifest requires schemaVersion 1, 1–15 explicit candidates, 1–64 pool inputs and 1–512 executions.");
  }
  const ids = new Set(["parent"]);
  const candidates = value.candidates.map((item): Candidate => {
    if (!shape(item, ["id", "artifact"]) || typeof item.id !== "string" || !idPattern.test(item.id) || ids.has(item.id)) {
      throw new Error("Invalid, reserved or duplicate query candidate ID.");
    }
    ids.add(item.id);
    return { id: item.id, artifact: item.artifact };
  });
  const pool = value.pool.map((item): PoolRow => {
    if (!shape(item, ["id", "input", "cost"]) || typeof item.id !== "string" || !idPattern.test(item.id) || !integer(item.cost, 1, 1000)) {
      throw new Error("A query row requires an ID, unlabeled input and integer cost from 1 through 1000.");
    }
    return { id: item.id, input: item.input, cost: item.cost };
  });
  validateImprovementCases(pool.map(({ id, input }) => ({ id, input, expected: null })));
  return { candidates, pool, maxExecutions: value.maxExecutions };
}

let selectorIdentity: Promise<string> | undefined;
function selectorSha256() {
  const suffix = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return selectorIdentity ??= Promise.all(["review-query-engine", "improvement-review-query"].map(async name =>
    digestImprovement(await readFile(new URL(name + suffix, import.meta.url))))).then(inputIdentity);
}

function independentDevelopment(state: Ledger, context: ReturnType<typeof proposalContext>, candidates: Candidate[]) {
  const cohorts = reviewedCohorts(state, context.release, candidates.map(candidate => candidate.artifact));
  const fixed = [...state.cases, ...state.rescores.flatMap(rescore => rescore.cases)];
  const known = context.development.filter(entry => Object.hasOwn(entry, "expected"));
  if (known.length > 100) throw new Error("Review query supports up to 100 corrected development inputs.");
  for (const entry of known) {
    const row = { ...entry, id: entry.runId };
    if (!cohorts.identified(row) || fixed.some(source => cohorts.overlap(row, source))) {
      throw new Error("Corrected development input overlaps a fixed cohort under the declared candidates.");
    }
  }
  return { cohorts, fixed, known };
}

async function prepare(state: Ledger, ledgerId: string, manifest: Manifest, archivedSelector?: string) {
  const context = proposalContext(state, true);
  const { release, development } = context;
  const execution = archivedSelector
    ? state.requalifications?.findLast(item => item.releaseId === release.id)?.execution ?? release.execution
    : await improvementExecutionIdentity();
  if (!execution) throw new Error("Historical query release has no execution identity.");
  await assertImprovementReleaseRunnable(state, release, execution);
  const candidates = [{ id: "parent", artifact: release.artifact }, ...manifest.candidates];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    validateImprovementArtifact(state.domain, candidate.artifact);
    const digest = inputIdentity(candidate.artifact);
    if (seen.has(digest)) throw new Error("Duplicate query candidate artifact.");
    seen.add(digest);
  }
  const { cohorts, fixed, known } = independentDevelopment(state, context, candidates);
  const reserved = [...fixed, ...state.runs, ...manifest.pool];
  for (const row of manifest.pool) {
    if (!cohorts.identified(row) || reserved.some(other => other !== row && cohorts.overlap(row, other))) {
      throw new Error("Query inputs must have independent cohorts across the pool, suite and historical runs.");
    }
  }
  return { candidates, known: known.map(entry => ({ id: entry.runId, input: entry.input, expected: entry.expected })),
    binding: { schemaVersion: 1, objectId: state.objectId, ledgerId, releaseId: release.id, domain: state.domain, execution,
      selectorSha256: archivedSelector ?? await selectorSha256(), developmentSha256: inputIdentity(development), knownRuns: known.map(entry => entry.runId) } };
}

async function select(prepared: Awaited<ReturnType<typeof prepare>>, manifest: Manifest) {
  return selectReviewQuery(prepared.binding.domain, prepared.candidates, prepared.known, manifest.pool, manifest.maxExecutions);
}

export async function runImprovementQuery(workspace: string, objectId: string, manifestPath: string) {
  const bytes = await readBounded(manifestPath, dataLimit);
  const manifest = parseManifest(bytes);
  const { state, id } = await readImprovementLedger(workspace, objectId);
  const prepared = await prepare(state, id, manifest);
  const selection = await select(prepared, manifest);
  const report = { ...prepared.binding, selection };
  const reportText = encodeImprovement(report);
  if (Buffer.byteLength(reportText) > reportLimit) throw new Error("Query report exceeds its archive budget.");
  const row = manifest.pool.find(item => item.id === selection.selected?.id);
  const sample = row && JSON.stringify(row.input) + "\n";
  const receipt: Receipt = { schemaVersion: 1, objectId, ledgerId: id, manifestSha256: digestImprovement(bytes),
    reportSha256: digestImprovement(reportText), sampleSha256: sample === undefined ? null : digestImprovement(sample) };
  const receiptText = encodeImprovement(receipt);
  const runDirectory = await writeLocalArchive(workspace, "improvement-query", { "manifest.json": bytes, "report.json": reportText,
    "receipt.json": receiptText, ...(sample !== undefined && { "sample.json": sample }) });
  return { runDirectory, receiptSha256: digestImprovement(receiptText), report };
}

async function verifiedBytes(dir: string, name: string, digest: string, limit: number) {
  if (!hash(digest)) throw new Error("Invalid review-query SHA-256.");
  const bytes = await readBounded(join(dir, name), limit);
  if (digestImprovement(bytes) !== digest) throw new Error("Query digest differs for " + name + ".");
  return bytes;
}

// Adjudication reads committed prediction groups. Only replay and proposal execute candidate code.
function readSelection(raw: unknown, candidates: Candidate[], manifest: Manifest): ReviewQueryResult {
  if (!shape(raw, ["status", "coverage", "survivors", "selected", "work"])
      || !["review", "none-consistent", "one-consistent", "no-disagreement", "budget-exhausted", "evaluation-failed"].includes(String(raw.status))
      || !["exhaustive", "optimal", "partial", "not-needed"].includes(String(raw.coverage))
      || !Array.isArray(raw.survivors) || new Set(raw.survivors).size !== raw.survivors.length
      || raw.survivors.some(id => !candidates.some(candidate => candidate.id === id))
      || !shape(raw.work, ["knownExecutions", "poolExecutions", "failedExecutions", "completedPoolInputs", "failedPoolInputs"])
      || !Object.values(raw.work).every(count => integer(count, 0, manifest.maxExecutions))
      || Number(raw.work.poolExecutions) + Number(raw.work.knownExecutions) > manifest.maxExecutions
      || (raw.status === "review") !== (raw.selected !== null)) throw new Error("Invalid archived query selection.");
  if (raw.selected !== null) {
    const item = raw.selected;
    if (!shape(item, ["id", "cost", "guaranteedEliminations", "groups"])
        || !manifest.pool.some(row => row.id === item.id && row.cost === item.cost)
        || !Array.isArray(item.groups) || item.groups.length < 2 || item.groups.length > raw.survivors.length) {
      throw new Error("Invalid archived query sample.");
    }
    const groups: string[][] = [];
    const digests = new Set<string>();
    for (const group of item.groups) {
      if (!shape(group, ["valueSha256", "candidateIds"]) || !hash(group.valueSha256) || digests.has(group.valueSha256)
          || !Array.isArray(group.candidateIds) || !group.candidateIds.length) throw new Error("Invalid archived query prediction group.");
      digests.add(group.valueSha256);
      groups.push(group.candidateIds);
    }
    if (!isDeepStrictEqual(groups.flat().sort(), [...raw.survivors].sort())
        || item.guaranteedEliminations !== raw.survivors.length - Math.max(...groups.map(group => group.length))) {
      throw new Error("Invalid archived query prediction partition.");
    }
  }
  return raw as unknown as ReviewQueryResult;
}

async function openArchive(workspace: string, objectId: string | undefined, dir: string, sha: string,
  backupHeads?: Readonly<Record<string, string>>) {
  const raw = decodeUniqueJson(await verifiedBytes(dir, "receipt.json", sha, 4096), "query receipt");
  if (!shape(raw, ["schemaVersion", "objectId", "ledgerId", "reportSha256", "manifestSha256", "sampleSha256"])
      || raw.schemaVersion !== 1 || typeof raw.objectId !== "string" || (objectId !== undefined && raw.objectId !== objectId) || typeof raw.ledgerId !== "string"
      || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(raw.ledgerId) || !hash(raw.reportSha256)
      || !hash(raw.manifestSha256) || !(raw.sampleSha256 === null || hash(raw.sampleSha256))) throw new Error("Invalid review-query receipt or object.");
  const [manifestBytes, reportBytes] = await Promise.all([verifiedBytes(dir, "manifest.json", raw.manifestSha256, dataLimit),
    verifiedBytes(dir, "report.json", raw.reportSha256, reportLimit)]);
  const manifest = parseManifest(manifestBytes);
  objectId = raw.objectId;
  const ref = improvementStoreRef(objectId);
  if (backupHeads && !Object.hasOwn(backupHeads, objectId)) throw new Error("Query object is absent from the backup ledger snapshot.");
  await gitImprovementStore(workspace, ["merge-base", "--is-ancestor", raw.ledgerId, backupHeads?.[objectId] ?? ref]);
  const state = await readImprovementStoreState(workspace, raw.ledgerId);
  validateLedger(state, objectId);
  const saved = decodeUniqueJson(reportBytes, "query report");
  if (saved === null || typeof saved !== "object" || !("selection" in saved)) throw new Error("Invalid review-query report.");
  if (!("selectorSha256" in saved) || !hash(saved.selectorSha256)) throw new Error("Invalid archived query selector.");
  const prepared = await prepare(state, raw.ledgerId, manifest, backupHeads ? saved.selectorSha256 : undefined);
  const { selection: stored, ...binding } = saved;
  if (!isDeepStrictEqual(binding, prepared.binding)) throw new Error("Query report binding differs from the historical ledger, release or runtime.");
  const selection = readSelection(stored, prepared.candidates, manifest);
  const sample = manifest.pool.find(row => row.id === selection.selected?.id);
  if (sample && typeof raw.sampleSha256 === "string") {
    const bytes = await verifiedBytes(dir, "sample.json", raw.sampleSha256, dataLimit);
    if (!bytes.equals(Buffer.from(JSON.stringify(sample.input) + "\n"))) throw new Error("Query sample differs from the selected manifest input.");
  } else if (sample || raw.sampleSha256 !== null) throw new Error("Query sample binding is missing or unexpected.");
  return { prepared, manifest, sample, report: { ...prepared.binding, selection } };
}

/** Validate a portable receipt against bundled history without invoking any candidate or requiring its runtime. */
export function inspectBackupReviewQuery(workspace: string, dir: string, sha: string, heads: Readonly<Record<string, string>>) {
  return openArchive(workspace, undefined, dir, sha, heads);
}

async function replayArchive(workspace: string, objectId: string, dir: string, sha: string) {
  const archive = await openArchive(workspace, objectId, dir, sha);
  const rerun = await select(archive.prepared, archive.manifest);
  if (!isDeepStrictEqual(rerun, archive.report.selection)) throw new Error("Replayed query differs from the archived selection.");
  return archive;
}

export async function replayImprovementQuery(workspace: string, objectId: string, dir: string, sha: string) {
  const { report } = await replayArchive(workspace, objectId, dir, sha);
  return { receiptSha256: sha, report };
}

function adjudicate(selection: ReviewQueryResult, sampleId: unknown, expected: unknown) {
  const sample = selection.selected;
  if (!sample || sample.id !== sampleId) throw new Error("Review label must bind the selected query sample.");
  validateImprovementCases([{ id: sample.id, input: null, expected }]);
  const expectedSha256 = inputIdentity(expected);
  const survivors = sample.groups.find(group => group.valueSha256 === expectedSha256)?.candidateIds ?? [];
  return { sampleId: sample.id, expectedSha256, survivors,
    status: survivors.length === 1 ? "one-consistent" : survivors.length ? "ambiguous" : "none-consistent" };
}

export async function reviewImprovementQuery(workspace: string, objectId: string, dir: string, sha: string, labelPath: string) {
  const { report } = await openArchive(workspace, objectId, dir, sha);
  const label = decodeUniqueJson(await readBounded(labelPath, dataLimit), "query review label");
  if (!shape(label, ["schemaVersion", "sampleId", "expected"]) || label.schemaVersion !== 1) throw new Error("Invalid review-query label.");
  const assessment = { schemaVersion: 1, objectId, querySha256: sha, ...adjudicate(report.selection, label.sampleId, label.expected) };
  return { ...assessment, receiptSha256: digestImprovement(encodeImprovement(assessment)) };
}

export async function proposeImprovementQuery(workspace: string, objectId: string, dir: string, sha: string, runId: string) {
  const { report, manifest, sample } = await replayArchive(workspace, objectId, dir, sha);
  if (!sample) throw new Error("A query proposal requires a selected sample.");
  const { id, state } = await readImprovementLedger(workspace, objectId);
  const context = proposalContext(state, true);
  if (state.active !== report.releaseId) throw new Error("The query parent release changed.");
  if (inputIdentity(context.development.filter(entry => entry.runId !== runId)) !== report.developmentSha256) {
    throw new Error("Development feedback changed after the query was archived.");
  }
  const { known } = independentDevelopment(state, context, manifest.candidates);
  const run = state.runs.find(entry => entry.id === runId);
  const label = context.development.find(entry => entry.runId === runId);
  if (!run || run.releaseId !== state.active || run.trialId !== null || run.evaluator !== report.execution.evaluator
      || run.runtime !== report.execution.runtime || !isDeepStrictEqual(run.input, sample.input) || !label || !Object.hasOwn(label, "expected")) {
    throw new Error("A query proposal requires mature feedback from a baseline run of the selected sample on the current release.");
  }
  const review = adjudicate(report.selection, sample.id, label.expected);
  if (review.survivors.length !== 1 || review.survivors[0] === "parent") throw new Error("A query proposal requires one consistent non-parent candidate.");
  const candidate = manifest.candidates.find(item => item.id === review.survivors[0])!;
  const reviewQuery = { receiptSha256: sha, runId, expectedSha256: review.expectedSha256 };
  const method = "review-query@1/" + inputIdentity([sha, runId, review.expectedSha256]);
  const developmentRuns = known.map(entry => entry.runId);
  function existing(ledger: Ledger) {
    const trial = ledger.trials.find(entry => entry.search?.method === method && entry.parent === report.releaseId
      && isDeepStrictEqual(entry.artifact, candidate.artifact) && isDeepStrictEqual(entry.developmentRuns, developmentRuns));
    if (trial) {
      if (ledger.invalidatedTrials?.includes(trial.id)) throw new Error("The previously registered review-query trial was invalidated.");
      return { objectId, ...trial, status: trial.decision.status };
    }
    const search = ledger.searches.find(entry => entry.method === method && entry.parent === report.releaseId
      && isDeepStrictEqual(entry.developmentRuns, developmentRuns));
    if (search) return { objectId, ...search };
  }
  const completed = existing(state);
  if (completed) return completed;
  try {
    return await proposeImprovement(workspace, objectId, { parent: report.releaseId, budget: 1, candidates: [candidate.artifact] },
      { method, contextSha256: inputIdentity(context.development), includeAccepted: true, reviewQuery, expectedLedgerId: id });
  } catch (error) {
    // Parallel retries race on the ordinary proposal's compare-and-swap ledger write.
    const latest = (await readImprovementLedger(workspace, objectId)).state;
    if (latest.active === report.releaseId && inputIdentity(proposalContext(latest, true).development) === inputIdentity(context.development)) {
      const won = existing(latest);
      if (won) return won;
    }
    throw error;
  }
}
