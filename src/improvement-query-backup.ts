import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { inputIdentity } from "./improvement-identity.ts";
import { inspectBackupReviewQuery } from "./improvement-review-query.ts";
import { digestImprovement, encodeImprovement } from "./improvement-store.ts";
import { governanceObjectId, type Ledger } from "./improvement.ts";

export const queryArchivePattern = /^improvement-query-[A-Za-z0-9]{6}$/u;
export const queryArchiveLimits = { "receipt.json": 4096, "report.json": 128 * 1024, "manifest.json": 2 * 1024 * 1024,
  "sample.json": 2 * 1024 * 1024 };
export type QueryBackupFile = { name: string; sha256: string; sample: boolean };

export async function checkBackupQueries(workspace: string, directory: string, heads: Record<string, string>,
  states: ReadonlyMap<string, unknown>, files: QueryBackupFile[], allowMissing: boolean) {
  const verified = new Map<string, { objectId: string; releaseId: string; knownRuns: string[]; inputSha256?: string;
    candidatesByAnswer: Map<string, string> }>();
  for (const file of files) {
    const { sample, manifest, report } = await inspectBackupReviewQuery(workspace, join(directory, "runs", file.name), file.sha256, heads);
    if (file.sample !== Boolean(sample)) throw new Error("Backup sample inventory differs from its query receipt.");
    const candidatesByAnswer = new Map<string, string>();
    for (const group of report.selection.selected?.groups ?? []) {
      if (group.candidateIds.length !== 1) continue;
      const candidate = manifest.candidates.find(entry => entry.id === group.candidateIds[0]);
      if (candidate) candidatesByAnswer.set(group.valueSha256, digestImprovement(encodeImprovement(candidate.artifact)));
    }
    verified.set(file.sha256, { objectId: report.objectId, releaseId: report.releaseId,
      knownRuns: report.knownRuns, inputSha256: sample && inputIdentity(sample.input), candidatesByAnswer });
  }
  const missing = new Map<string, { objectId: string; receiptSha256: string }>();
  for (const [objectId, value] of states) {
    if (objectId === governanceObjectId) continue;
    // The workspace store validated every ledger before exposing these states to the backup.
    const state = value as Ledger;
    const runs = new Map(state.runs.map(run => [run.id, run]));
    for (const entry of [...state.trials, ...state.searches]) {
      const search = "decision" in entry ? entry.search : entry;
      const origin = search?.reviewQuery;
      if (!origin) continue;
      const query = verified.get(origin.receiptSha256);
      if (!query) {
        if (!allowMissing) throw new Error("Missing review query archive for " + objectId + ": " + origin.receiptSha256);
        missing.set(objectId + "/" + origin.receiptSha256, { objectId, receiptSha256: origin.receiptSha256 });
        continue;
      }
      if (query.objectId !== objectId || query.releaseId !== entry.parent || query.inputSha256 !== runs.get(origin.runId)?.inputSha256
          || query.candidatesByAnswer.get(origin.expectedSha256) !== search.attempts[0].artifactSha256
          || !isDeepStrictEqual(entry.developmentRuns, [...query.knownRuns, origin.runId])) {
        throw new Error("Backup review query conflicts with the bound label, parent release or candidate in the Git ledger.");
      }
    }
  }
  return { reviewArchiveCoverage: missing.size ? "legacy-incomplete" as const : "complete" as const,
    missingReviewQueries: [...missing.values()] };
}
