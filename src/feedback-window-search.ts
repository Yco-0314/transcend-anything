import { validateCollectionTraining, type CollectionTraining } from "./collection-search-history.ts";
import { feedbackWindowMethod, validateFeedbackWindowPlanning, type FeedbackWindowPlanning } from "./feedback-window.ts";
import { digestPattern, inputIdentity } from "./improvement-identity.ts";
import { validateImprovementArtifact, type DataQualityArtifactV1 } from "./improvement-domains.ts";
import { requiredFeedbackMethod, validateRequiredFeedbackPlanning, type RequiredFeedbackPlanning } from "./quality-required-feedback.ts";

export type FeedbackWindowSearch = {
  planning: FeedbackWindowPlanning;
  feedbackSha256: string;
  training?: CollectionTraining;
};
export type RequiredFieldSearch = {
  planning: RequiredFeedbackPlanning;
  allowlistSha256: string;
  declarations: DataQualityArtifactV1;
  feedbackSha256: string;
};
export type ReviewQueryEvidence = { receiptSha256: string; runId: string; expectedSha256: string };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate the public search costs before an imported ledger can present them as evidence. */
export function validateReviewedSearch(search: unknown, domain: unknown, runs: unknown, failed = false) {
  if (!record(search)) return;
  const windows = search.method === feedbackWindowMethod || Object.hasOwn(search, "feedbackWindow");
  const fields = search.method === requiredFeedbackMethod || Object.hasOwn(search, "requiredFields");
  const query = Object.hasOwn(search, "reviewQuery") || (typeof search.method === "string" && search.method.startsWith("review-query@1/"));
  if (!windows && !fields && !query) return;
  const data = fields ? search.requiredFields : search.feedbackWindow;
  if (!Array.isArray(runs) || runs.length > 100 || runs.some(id => typeof id !== "string" || !id)
      || new Set(runs).size !== runs.length || !Array.isArray(search.attempts)
      || typeof search.budget !== "number" || !Number.isSafeInteger(search.budget) || search.budget < 1
      || search.budget > 10 || search.attempts.length > search.budget) throw new Error("Invalid reviewed candidate search.");
  if (query) {
    const origin = search.reviewQuery;
    if (windows || fields || search.budget !== 1 || search.attempts.length !== 1 || !record(origin)
        || Object.keys(origin).length !== 3 || typeof origin.receiptSha256 !== "string" || !digestPattern.test(origin.receiptSha256)
        || typeof origin.expectedSha256 !== "string" || !digestPattern.test(origin.expectedSha256)
        || typeof origin.runId !== "string" || !runs.includes(origin.runId)
        || search.method !== "review-query@1/" + inputIdentity([origin.receiptSha256, origin.runId, origin.expectedSha256])) {
      throw new Error("Invalid review query provenance.");
    }
  } else {
    if ((fields && windows) || domain !== (fields ? "data-quality" : "coding")
        || search.method !== (fields ? requiredFeedbackMethod : feedbackWindowMethod) || !record(data)
        || typeof data.feedbackSha256 !== "string" || !digestPattern.test(data.feedbackSha256)) {
      throw new Error("Invalid reviewed candidate search evidence.");
    }
    validatePlanning(fields, data, search.attempts.length, runs.length);
  }
  if (failed && (search.status !== "no-candidate" || typeof search.id !== "string" || !search.id
      || typeof search.parent !== "string" || !search.parent)) throw new Error("Invalid reviewed candidate search lineage.");
  const seen = new Set<string>();
  for (const attempt of search.attempts) {
    if (!record(attempt) || typeof attempt.artifactSha256 !== "string" || !digestPattern.test(attempt.artifactSha256)
        || seen.has(attempt.artifactSha256) || typeof attempt.valid !== "boolean" || typeof attempt.elapsedMs !== "number"
        || !Number.isFinite(attempt.elapsedMs) || attempt.elapsedMs < 0 || typeof attempt.casesPassed !== "number"
        || !Number.isSafeInteger(attempt.casesPassed) || attempt.casesPassed < 0 || attempt.casesPassed > runs.length
        || ((!attempt.valid || (failed && !query)) && attempt.casesPassed !== 0)) throw new Error("Invalid reviewed candidate attempt.");
    seen.add(attempt.artifactSha256);
  }
}

function validatePlanning(fields: boolean, data: Record<string, unknown>, attempts: number, runs: number) {
  if (fields) {
    if (typeof data.allowlistSha256 !== "string" || !digestPattern.test(data.allowlistSha256)
        || Object.keys(data).length !== 4 || !record(data.declarations)) throw new Error("Invalid required-field declaration evidence.");
    validateImprovementArtifact("data-quality", data.declarations);
    validateRequiredFeedbackPlanning(data.planning, attempts);
    const declarations = data.declarations as DataQualityArtifactV1;
    if (data.allowlistSha256 !== inputIdentity(declarations) || !record(data.planning)
        || declarations.checks.length !== data.planning.declaredChecks
        || declarations.checks.some(check => check.kind !== "required")) throw new Error("Invalid required-field declaration evidence.");
  } else {
    validateFeedbackWindowPlanning(data.planning, attempts);
    if (data.training !== undefined) validateCollectionTraining(data.training);
  }
  if (!record(data.planning) || Number(fields ? data.planning.reviewedInputs : data.planning.reviewed) > runs) {
    throw new Error("Invalid review count in the archived candidate search.");
  }
}
