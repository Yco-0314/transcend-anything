import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyContextRoute(fixtures, call, scratch) {
  const fit = call(["text-route-fit", join(fixtures, "training.jsonl"), "--context-policy", join(fixtures, "policy.json")]);
  const prediction = call(["text-route-predict", fit.runDirectory, fit.fitSha256, join(fixtures, "tickets.jsonl")]);
  const packet = join(prediction.runDirectory, "predictions.json");
  const audit = await readFile(join(prediction.runDirectory, "context-decisions.json"));
  assert.equal(createHash("sha256").update(audit).digest("hex"), prediction.contextDecisionsSha256);
  const decisions = JSON.parse(audit);
  assert.equal(decisions.predictionsSha256, prediction.predictionsSha256);
  assert.deepEqual(decisions.rows, [
    { id: "new-1", reason: "context-majority", observations: 3, leadingVotes: 2 },
    { id: "new-2", reason: "unseen-context", observations: 0, leadingVotes: 0 },
  ]);
  const labels = join(fixtures, "labels.jsonl");
  const scores = call(["text-route-score", packet, prediction.predictionsSha256, labels]);
  assert.deepEqual(scores.rows.map(row => [row.id, row.baseline, row.candidate, row.outcome]), [
    ["new-1", "shipping", "accounts", "fixed"], ["new-2", "shipping", "shipping", "both-correct"],
  ]);
  const updated = call(["text-route-update", fit.runDirectory, fit.fitSha256, prediction.runDirectory,
    prediction.predictionsSha256, labels, scores.labelsSha256]);
  assert.equal(updated.report.resolved, 7);
  assert.equal(updated.report.method, fit.report.method);
  const empty = join(scratch, "empty-route-reviews.jsonl");
  await writeFile(empty, "");
  const tracked = call(["text-route-update", fit.runDirectory, fit.fitSha256, prediction.runDirectory,
    prediction.predictionsSha256, empty, createHash("sha256").update("").digest("hex"), "--retain-pending"]);
  assert.equal(tracked.report.pending, 2);
  const apply = current => ["text-route-review-late", current.runDirectory, current.fitSha256, prediction.runDirectory,
    prediction.predictionsSha256, labels, scores.labelsSha256];
  const completed = call(apply(tracked));
  assert.equal(completed.report.pending, 0);
  assert.equal(completed.report.resolved, 7);
  call(apply(completed), 2);
  const requested = join(scratch, "selected-route-reviews.jsonl");
  const request = JSON.stringify({ id: "new-1", queue: null });
  await writeFile(requested, request);
  const selected = call(["text-route-update", fit.runDirectory, fit.fitSha256, prediction.runDirectory,
    prediction.predictionsSha256, requested, createHash("sha256").update(request).digest("hex"), "--retain-requested"]);
  assert.equal(selected.report.pending, 1);
  call(apply(selected), 2);
  const reviewOutcome = await verifyUnrepresentableQueue(scratch, call);
  return { fixed: scores.fixed, regressed: scores.regressed, updatedReviewedTotal: updated.report.resolved,
    pendingBeforeReviews: tracked.report.pending, pendingAfterReviews: completed.report.pending,
    individuallyRequested: selected.report.pending, reviewOutcome };
}

async function verifyUnrepresentableQueue(scratch, call) {
  const write = async (name, rows) => {
    const file = join(scratch, name);
    const data = rows.map(r => JSON.stringify(r)).join("\n");
    await writeFile(file, data);
    return [file, createHash("sha256").update(data).digest("hex")];
  };
  const [training] = await write("existing-queues.jsonl", Array.from({ length: 128 }, (_, i) => ({
    id: String(i), text: "known request " + i, queue: "queue-" + i,
  })));
  const root = call(["text-route-fit", training]);
  const ticket = { id: "new-queue", text: "new department request" };
  const [tickets] = await write("novel-queue-ticket.jsonl", [ticket]);
  const predicted = call(["text-route-predict", root.runDirectory, root.fitSha256, tickets]);
  const original = [predicted.runDirectory, predicted.predictionsSha256];
  const request = await write("novel-request.jsonl", [{ id: ticket.id, queue: null }]);
  const parent = call(["text-route-update", root.runDirectory, root.fitSha256, ...original, ...request, "--retain-requested"]);
  const labels = await write("novel-answer.jsonl", [{ id: ticket.id, queue: "queue-128" }]);
  const recorded = call(["text-route-review-late", parent.runDirectory, parent.fitSha256, ...original, ...labels], 1);
  assert.equal(recorded.status, "reviews-recorded");
  assert.equal(recorded.reason, "training-queue-limit");
  assert.equal(Object.hasOwn(recorded, "fitSha256"), false);
  const receipt = await readFile(join(recorded.runDirectory, "review.json"));
  const rows = await readFile(join(recorded.runDirectory, "reviewed-rows.jsonl"));
  assert.equal(createHash("sha256").update(receipt).digest("hex"), recorded.reviewSha256);
  assert.equal(createHash("sha256").update(rows).digest("hex"), JSON.parse(receipt).reviewedRowsSha256);
  assert.deepEqual(JSON.parse(rows.toString()), { ...ticket, queue: "queue-128" });
  return recorded.status;
}
