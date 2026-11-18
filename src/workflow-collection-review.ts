import { isDeepStrictEqual } from "node:util";

import { jsonMemberCount, type TextLocation } from "./collection-source.ts";
import { executeImprovement } from "./improvement-domains.ts";
import { improvementExecutionIdentity } from "./improvement-identity.ts";
import { digestImprovement } from "./improvement-store.ts";
import { readBounded } from "./local-archive.ts";
import { verifiedWorkflowCollection } from "./workflow-collection.ts";

type Label = { outcome: "route"; queue: string } | { outcome: "unknown" | "abstain" };
type Review = { id: string; reference: string } & Label;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.isWellFormed()
  && value.length <= 256 && value.trim().length > 0;
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function parseReviews(raw: Buffer) {
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  const packet: unknown = JSON.parse(decoded);
  if (!record(packet) || Object.keys(packet).length !== 4 || packet.schemaVersion !== 1 || !isDigest(packet.collectionReportSha256)
      || !text(packet.reviewer) || !Array.isArray(packet.rows) || packet.rows.length > 128) {
    throw new Error("Expected a version 1 review packet with a reviewer, collection digest and reviewed rows.");
  }
  const rows = new Map<string, Review>();
  let members = 4;
  for (const row of packet.rows) {
    if (!record(row) || !isDigest(row.id) || !text(row.reference) || rows.has(row.id)) throw new Error("Invalid or repeated reviewed sample.");
    const { id, reference, outcome } = row;
    if (outcome === "route" && text(row.queue) && Object.keys(row).length === 4) {
      rows.set(id, { id, reference, outcome, queue: row.queue });
      members += 4;
    } else if ((outcome === "unknown" || outcome === "abstain") && Object.keys(row).length === 3) {
      rows.set(id, { id, reference, outcome });
      members += 3;
    } else throw new Error("Each review needs a route with one queue, an unknown outcome, or an abstention.");
  }
  if (jsonMemberCount(decoded) !== members) throw new Error("Duplicate JSON member in review packet.");
  return { collectionReportSha256: packet.collectionReportSha256, reviewer: packet.reviewer, rows };
}

type ResolvedSample = { id: string; topic: string; text: string; queue: string; reference: string; source: TextLocation };

function projectionErrors(samples: ResolvedSample[], key: (sample: ResolvedSample) => string) {
  const groups = new Map<string, Map<string, { count: number; example: ResolvedSample }>>();
  for (const sample of samples) {
    const value = key(sample);
    const votes = groups.get(value) ?? new Map<string, { count: number; example: ResolvedSample }>();
    const vote = votes.get(sample.queue);
    if (vote) vote.count++;
    else votes.set(sample.queue, { count: 1, example: sample });
    groups.set(value, votes);
  }

  let singletonGroups = 0, minimumErrors = 0;
  const conflicts = [], conflictingPairs = [];
  for (const [value, votes] of [...groups].sort(([a], [b]) => compare(a, b))) {
    const total = [...votes.values()].reduce((sum, vote) => sum + vote.count, 0);
    if (total === 1) singletonGroups++;
    if (votes.size < 2) continue;
    const ordered = [...votes].sort(([a], [b]) => compare(a, b));
    const queueCounts = ordered.map(([queue, { count }]) => ({ queue, count }));
    const errors = total - Math.max(...queueCounts.map(({ count }) => count));
    minimumErrors += errors;
    conflicts.push({ value, queueCounts, minimumErrors: errors });
    conflictingPairs.push(ordered.slice(0, 2).map(([, { example: { id, reference, queue, source } }]) =>
      ({ id, reference, queue, source })));
  }
  return { conflicts, summary: { groups: groups.size, singletonGroups, minimumErrors, conflictingPairs } };
}

export async function scoreWorkflowReview(workspace: string, directory: string, sourceDirectory: string, reviewPath: string, reviewSha256: string) {
  const raw = await readBounded(reviewPath, 1024 * 1024);
  if (digestImprovement(raw) !== reviewSha256) throw new Error("Review packet digest differs.");
  const reviewed = parseReviews(raw);
  const { report, release } = await verifiedWorkflowCollection(workspace, directory, sourceDirectory, reviewed.collectionReportSha256);
  if (reviewed.rows.size !== report.rows.length || report.rows.some((row) => !reviewed.rows.has(row.id))) {
    throw new Error("A review packet must cover every selected sample exactly once.");
  }

  const counts = { selected: report.rows.length, resolved: 0, unknown: 0, abstained: 0, baselineErrors: 0,
    suggestionCorrect: 0, suggestionWrong: 0, suggestionAbsent: 0, suggestionUnverifiable: 0, unresolvedWithoutSuggestion: 0,
    projectionConflicts: 0, minimumProjectionErrors: 0 };
  const resolved: ResolvedSample[] = [];
  const rows = [];
  for (const sample of report.rows) {
    const review = reviewed.rows.get(sample.id)!;
    const { topic, suggestedQueue } = sample;
    const baselineOutput = await executeImprovement("workflow", release.artifact, { topic, text: sample.text });
    rows.push({ ...review, topic, suggestedQueue, baselineOutput });
    if (review.outcome === "route") {
      counts.resolved++;
      if (!isDeepStrictEqual(baselineOutput, { queue: review.queue })) counts.baselineErrors++;
      if (suggestedQueue === null) counts.suggestionAbsent++;
      else if (suggestedQueue === review.queue) counts.suggestionCorrect++;
      else counts.suggestionWrong++;
      resolved.push({ ...review, topic, text: sample.text, source: sample.source });
    } else {
      if (review.outcome === "unknown") counts.unknown++;
      else counts.abstained++;
      if (suggestedQueue === null) counts.unresolvedWithoutSuggestion++;
      else counts.suggestionUnverifiable++;
    }
  }

  const topic = projectionErrors(resolved, (sample) => sample.topic);
  const conflicts = topic.conflicts.map(({ value, queueCounts, minimumErrors }) => ({ topic: value, queueCounts, minimumErrors }));
  counts.projectionConflicts = conflicts.length;
  counts.minimumProjectionErrors = topic.summary.minimumErrors;
  const projectionAudit = {
    topic: topic.summary,
    cleanedText: projectionErrors(resolved, (sample) => sample.text).summary,
    topicAndCleanedText: projectionErrors(resolved, (sample) => JSON.stringify([sample.topic, sample.text])).summary,
  };
  return { schemaVersion: 1, method: "routing-collection-review@1", collectionReportSha256: reviewed.collectionReportSha256,
    reviewSha256, reviewer: reviewed.reviewer, objectId: report.objectId, ledgerId: report.ledgerId,
    releaseId: release.id, execution: await improvementExecutionIdentity(), budget: report.budget, counts, conflicts, rows, projectionAudit };
}
