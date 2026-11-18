import { createHash } from "node:crypto";

import { jsonMemberCount } from "./collection-source.ts";
import { readBounded } from "./local-archive.ts";
import { readRouteRows, routeFileLimit, routeLabel, routeRowLimit } from "./text-route-input.ts";

type Prediction = { id: string; baseline: string; candidate: string };
type QueueCounts = { queue: string; total: number; baselineCorrect: number; candidateCorrect: number };

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseTextRoutePredictions(raw: Buffer) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  const packet: unknown = JSON.parse(text);
  if (!isRecord(packet) || Object.keys(packet).length !== 5 || packet.schemaVersion !== 1 ||
      packet.method !== "text-route-predictions@1" || !isDigest(packet.fitSha256) || !isDigest(packet.inputSha256) ||
      !Array.isArray(packet.rows) || packet.rows.length < 1 || packet.rows.length > routeRowLimit) {
    throw new Error("Invalid version 1 text routing prediction packet.");
  }
  const ids = new Set<string>();
  const rows: Prediction[] = [];
  for (const row of packet.rows) {
    if (!isRecord(row) || Object.keys(row).length !== 3 || !routeLabel(row.id) ||
        !routeLabel(row.baseline) || !routeLabel(row.candidate) || ids.has(row.id)) {
      throw new Error("Invalid or repeated text routing prediction.");
    }
    ids.add(row.id);
    rows.push({ id: row.id, baseline: row.baseline, candidate: row.candidate });
  }
  if (jsonMemberCount(text) !== 5 + rows.length * 3) throw new Error("Duplicate JSON member in predictions.");
  return { fitSha256: packet.fitSha256, inputSha256: packet.inputSha256, rows };
}

function metrics(groups: QueueCounts[], known: number, arm: "baselineCorrect" | "candidateCorrect") {
  const correct = groups.reduce((total, group) => total + group[arm], 0);
  const recallSum = groups.reduce((sum, group) => sum + group[arm] / group.total, 0);
  return { correct, accuracy: known ? correct / known : null, macroRecall: groups.length ? recallSum / groups.length : null };
}

export async function scoreTextRoutes(predictionsPath: string, predictionsSha256: string, labelsPath: string, includeReviewBounds = false) {
  const raw = await readBounded(predictionsPath, routeFileLimit);
  if (!isDigest(predictionsSha256) || digest(raw) !== predictionsSha256) throw new Error("Prediction file digest differs.");
  const predictions = parseTextRoutePredictions(raw);
  const labels = await readRouteRows(labelsPath, "labels");
  const expectedById = new Map(labels.rows.map(({ id, queue }) => [id, queue]));
  if (expectedById.size !== predictions.rows.length) throw new Error("Labels must cover precisely the predicted IDs.");

  const groups = new Map<string, QueueCounts>();
  const rows = [];
  let fixed = 0, regressed = 0, known = 0;
  for (const prediction of predictions.rows) {
    const expected = expectedById.get(prediction.id);
    if (expected === undefined) throw new Error("Missing label for predicted ID " + prediction.id + ".");
    if (expected === null) {
      rows.push({ ...prediction, expected, outcome: "unknown" });
      continue;
    }
    known++;
    const before = prediction.baseline === expected;
    const after = prediction.candidate === expected;
    if (after && !before) fixed++;
    if (before && !after) regressed++;
    const outcome = before ? (after ? "both-correct" : "regressed") : (after ? "fixed" : "both-wrong");
    rows.push({ ...prediction, expected, outcome });
    const group = groups.get(expected) ?? { queue: expected, total: 0, baselineCorrect: 0, candidateCorrect: 0 };
    group.total++;
    group.baselineCorrect += Number(before);
    group.candidateCorrect += Number(after);
    groups.set(expected, group);
  }
  const perQueue = [...groups.values()].sort((a, b) => a.queue < b.queue ? -1 : a.queue > b.queue ? 1 : 0);
  const report = { schemaVersion: 1, method: "text-route-score@1", fitSha256: predictions.fitSha256,
    inputSha256: predictions.inputSha256, predictionsSha256, labelsSha256: digest(labels.raw),
    total: rows.length, known, unknown: rows.length - known, fixed, regressed,
    baseline: metrics(perQueue, known, "baselineCorrect"), candidate: metrics(perQueue, known, "candidateCorrect"), perQueue, rows };
  if (!includeReviewBounds) return report;
  const unresolvedDisagreementIds = rows.filter(row => row.expected === null && row.baseline !== row.candidate).map(row => row.id);
  const observedNetCorrect = fixed - regressed;
  const minNetCorrect = observedNetCorrect - unresolvedDisagreementIds.length;
  const maxNetCorrect = observedNetCorrect + unresolvedDisagreementIds.length;
  let direction = "undetermined";
  if (minNetCorrect > 0) direction = "candidate-ahead";
  else if (maxNetCorrect < 0) direction = "baseline-ahead";
  else if (minNetCorrect === 0 && maxNetCorrect === 0) direction = "tied";
  return { ...report, reviewBounds: { observedNetCorrect, minNetCorrect, maxNetCorrect, direction, unresolvedDisagreementIds } };
}
