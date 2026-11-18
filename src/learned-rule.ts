import { join } from "node:path";
import { digestImprovement as sha, encodeImprovement as json } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { compareRuleChoices } from "./rule-change.ts";
import { asCase, asHistory, asReview, digest, maxFileBytes, maxRows, maxSeen, readBatch, readSpec, shape, type History, type Intake, type Spec } from "./learned-rule-input.ts";
import { decodeUniqueJson } from "./workflow-notice-json.ts";
import { learnRule } from "./learned-rule-search.ts";

import { applyReviews, checkedLineage, exposures, newLineage, type Lineage } from "./learned-rule-lineage.ts";

function derive(specRaw: Buffer, spec: Spec, history: { raw: Buffer; rows: History[] }, lineage: Lineage) {
  const { unreviewed, incomplete } = exposures(history.rows, lineage);
  const { rule, evidence } = learnRule(spec, history.rows);
  const ruleFile = json({ schemaVersion: 1, baseline: spec.baseline, alternative: spec.alternative, rule });
  const lineageFile = json({ schemaVersion: 1, ...lineage });
  const report = { schemaVersion: 1, method: "learned-rule-fit@1", specSha256: sha(specRaw), historySha256: sha(history.raw),
    lineageSha256: sha(lineageFile), ruleSha256: sha(ruleFile), baseline: spec.baseline, alternative: spec.alternative, costUnit: spec.costUnit,
    rows: history.rows.length, unreviewed, incomplete, rule, evidence };
  return { specRaw, spec, history, lineage, report, ruleFile, lineageFile, receipt: json(report) };
}
type Model = ReturnType<typeof derive>;

async function save(workspace: string, m: Model, extra: Record<string, string | Buffer> = {}) {
  const runDirectory = await writeLocalArchive(workspace, "learned-rule-fit", {
    "spec.json": m.specRaw, "history.jsonl": m.history.raw, "lineage.json": m.lineageFile,
    "rule.json": m.ruleFile, "fit.json": m.receipt, ...extra,
  });
  return { runDirectory, fitSha256: sha(m.receipt), report: m.report };
}
export async function fitLearnedRule(workspace: string, specPath: string, historyPath: string) {
  const specRaw = await readBounded(specPath, 32 * 1024);
  const spec = readSpec(specRaw);
  const history = await readBatch(historyPath, v => asHistory(v, spec), true);
  return save(workspace, derive(specRaw, spec, history, newLineage()));
}

async function restore(directory: string, expected: string) {
  const receipt = await readBounded(join(directory, "fit.json"), 16 * 1024);
  if (sha(receipt) !== digest(expected)) throw new Error("Frozen learned rule fit digest differs.");
  const [specRaw, lineageRaw, ruleRaw] = await Promise.all([
    readBounded(join(directory, "spec.json"), 32 * 1024), readBounded(join(directory, "lineage.json"), maxFileBytes),
    readBounded(join(directory, "rule.json"), 8 * 1024),
  ]);
  const spec = readSpec(specRaw), lineage = checkedLineage(lineageRaw);
  const history = await readBatch(join(directory, "history.jsonl"), v => asHistory(v, spec), true);
  const model = derive(specRaw, spec, history, lineage);
  if (!receipt.equals(Buffer.from(model.receipt)) || !ruleRaw.equals(Buffer.from(model.ruleFile)) || !lineageRaw.equals(Buffer.from(model.lineageFile))) {
    throw new Error("Frozen learned rule, history or lineage differs from replay.");
  }
  return model;
}

function forecast(model: Model, fitSha256: string, cases: { raw: Buffer; rows: Intake[] }) {
  const { ids, cohorts } = exposures(model.history.rows, model.lineage);
  const { rule } = model.report;
  const rows = cases.rows.map(r => {
    if (ids.has(sha(r.id)) || cohorts.has(r.cohortSha256)) throw new Error("Learned rule case reuses a past ID or cohort.");
    let selected = model.spec.baseline;
    if (rule.kind === "threshold") {
      const v = r.features[rule.feature];
      if (v !== null && (rule.operator === "<=" ? v <= rule.cutoff : v >= rule.cutoff)) selected = model.spec.alternative;
    }
    return { id: r.id, cohortSha256: r.cohortSha256, selected };
  });
  const bytes = json({ schemaVersion: 1, method: "learned-rule-predictions@1", fitSha256, casesSha256: sha(cases.raw), rows });
  if (Buffer.byteLength(bytes) > maxFileBytes) throw new Error("Frozen prediction packet exceeds 8 MiB.");
  return { bytes, rows: rows.length, predictionsSha256: sha(bytes) };
}

export async function predictLearnedRule(workspace: string, fitDirectory: string, fitSha256: string, casesPath: string) {
  const model = await restore(fitDirectory, fitSha256);
  const cases = await readBatch(casesPath, v => asCase(v, model.spec));
  const { bytes, rows, predictionsSha256 } = forecast(model, fitSha256, cases);
  const runDirectory = await writeLocalArchive(workspace, "learned-rule-predict", { "cases.jsonl": cases.raw, "predictions.json": bytes });
  return { runDirectory, predictionsSha256, rows };
}

function capacityReason(rowCount: number, exposed: number, rawBytes: number) {
  if (rowCount > maxRows) return "history-row-limit";
  if (exposed > maxSeen) return "exposure-limit";
  if (rawBytes > maxFileBytes) return "history-byte-limit";
}

export async function updateLearnedRule(workspace: string, fitDirectory: string, parentFitSha256: string,
  predictionDirectory: string, predictionsSha256: string, reviewsPath: string, reviewsSha256: string) {
  const model = await restore(fitDirectory, parentFitSha256);
  const cases = await readBatch(join(predictionDirectory, "cases.jsonl"), v => asCase(v, model.spec));
  const packet = await readBounded(join(predictionDirectory, "predictions.json"), maxFileBytes);
  if (sha(packet) !== digest(predictionsSha256)) throw new Error("Frozen prediction digest differs.");
  const original = shape(decodeUniqueJson(packet, "rule predictions"), ["schemaVersion", "method", "fitSha256", "casesSha256", "rows"]);
  if (original.schemaVersion !== 1 || original.method !== "learned-rule-predictions@1" || original.casesSha256 !== sha(cases.raw)
      || !Array.isArray(original.rows) || original.rows.length !== cases.rows.length) throw new Error("Frozen prediction cases differ.");
  const late = digest(original.fitSha256) !== parentFitSha256;
  if (late) {
    for (const [i, entry] of original.rows.entries()) {
      const r = shape(entry, ["id", "cohortSha256", "selected"]), c = cases.rows[i];
      if (c.id !== r.id || c.cohortSha256 !== r.cohortSha256
          || (r.selected !== model.spec.baseline && r.selected !== model.spec.alternative)) throw new Error("Frozen case identity or selection differs.");
    }
  } else if (!packet.equals(Buffer.from(forecast(model, parentFitSha256, cases).bytes))) {
    throw new Error("Frozen learned rule predictions do not replay from this parent and cases.");
  }
  const reviews = await readBatch(reviewsPath, asReview, true);
  if (sha(reviews.raw) !== digest(reviewsSha256)) throw new Error("Review digest differs.");
  const { rows, outstanding, reviewed } = applyReviews(model.history.rows, model.lineage, cases.rows, reviews.rows, predictionsSha256, late);
  const raw = reviews.rows.length ? Buffer.from(rows.map(r => JSON.stringify(r) + "\n").join("")) : model.history.raw;
  const exposed = model.report.rows + model.report.unreviewed + (late ? 0 : cases.rows.length);
  const reason = capacityReason(rows.length, exposed, raw.length);
  if (reason) {
    if (!reviewed.length) throw new Error("Cannot register a blind batch beyond the " + reason + ".");
    const reviewedRows = reviewed.map(row => JSON.stringify(row) + "\n").join("");
    const report = { schemaVersion: 1, method: "learned-rule-reviewed-evidence@1", reason, parentFitSha256, predictionsSha256,
      casesSha256: sha(cases.raw), reviewsSha256, reviewedRowsSha256: sha(reviewedRows), reviewed: reviewed.length, late };
    const receipt = json(report);
    const runDirectory = await writeLocalArchive(workspace, "learned-rule-review", {
      "reviews.jsonl": reviews.raw, "reviewed-rows.jsonl": reviewedRows, "review.json": receipt,
    });
    return { status: "reviews-recorded" as const, reason, runDirectory, reviewSha256: sha(receipt), report };
  }
  const lineage = { parentFitSha256, predictionsSha256, reviewsSha256, outstanding };
  const child = derive(model.specRaw, model.spec, { raw, rows }, lineage);
  const change = compareRuleChoices(model.report.rule, child.report.rule, model.spec.features);
  const update = json({ schemaVersion: 1, method: "learned-rule-update@1", parentFitSha256, predictionsSha256, reviewsSha256,
    childFitSha256: sha(child.receipt), late, predicted: cases.rows.length, reviewed: reviews.rows.length, change });
  return { ...await save(workspace, child, { "update.json": update, "reviews.jsonl": reviews.raw }), updateSha256: sha(update), change };
}
