import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { maxSourceBytes, validateImprovementArtifact } from "./improvement-domains.ts";
import { digestImprovement as sha, encodeImprovement as json } from "./improvement-store.ts";
import { readBounded, writeLocalArchive } from "./local-archive.ts";
import { fitContextVotes, parseTextRouteContextPolicy, type TextRouteContextPolicy } from "./text-route-context.ts";
export { parseTextRouteContextPolicy, type TextRouteContextPolicy } from "./text-route-context.ts";
import { freezePending, pendingByteLimit, readPending, retainReviews, ticketDigest, verifyPendingTraining, type PendingReviews } from "./text-route-pending.ts";
import { parseTextRoutePredictions } from "./text-route-score.ts";
import { textRouteOverlap } from "./text-route-overlap.ts";
import { checkTrainingBytes, TextRouteCapacityError } from "./text-route-capacity.ts";
import { readRouteRows, readRouteTrainingArchive, routeFileLimit, routeRowLimit, type RouteRow } from "./text-route-input.ts";
import { makeTextRouter, makeTopicRouter, textFeatures, textWords } from "./text-route-runtime.mjs";

const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
type Counts = Map<string, number>;
function increment(counts: Counts, key: string) {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function majority(votes: Counts) {
  return [...votes].sort(([a, x], [b, y]) => y - x || cmp(a, b))[0][0];
}

function titleDigest(row: RouteRow) {
  return sha(JSON.stringify(textWords(row.text).sort()));
}

function registerTitle(seen: Set<string>, row: RouteRow) {
  const fingerprint = titleDigest(row);
  if (seen.has(fingerprint)) throw new Error("Repeated title word counts in training or prediction data at " + row.id + ".");
  seen.add(fingerprint);
}

type Batch = Awaited<ReturnType<typeof readRouteRows>>;

async function fit(training: Batch, policy?: TextRouteContextPolicy) {
  const ids = new Set<string>(), titles = new Set<string>(), totals: Counts = new Map();
  const topics = new Map<string, Counts>();
  const queues = new Map<string, { total: number; terms: Counts }>();
  let unresolved = 0;
  for (const row of training.rows) {
    ids.add(sha(row.id));
    registerTitle(titles, row);
    if (row.queue === null) { unresolved++; continue; }
    const votes = topics.get(row.topic) ?? new Map<string, number>();
    increment(votes, row.queue);
    topics.set(row.topic, votes);
    increment(totals, row.queue);
    const stats = queues.get(row.queue) ?? { total: 0, terms: new Map<string, number>() };
    for (const token of textFeatures(row.text, row.topic)) {
      increment(stats.terms, token);
      stats.total++;
    }
    queues.set(row.queue, stats);
    if (queues.size > 128) throw new TextRouteCapacityError("training-queue-limit", "Expected at most 128 training queues.");
  }
  if (!queues.size) throw new Error("Training needs a resolved queue.");
  const fallback = majority(totals);
  const routes = [...topics].map(([topic, votes]) => [topic ?? null, majority(votes)]).sort(([a], [b]) => cmp(a ?? "", b ?? ""));
  const classes = [...queues].sort(([a], [b]) => cmp(a, b)).map(([queue, stats]) => ({
    queue, documents: totals.get(queue), total: stats.total, terms: [...stats.terms].sort(([a], [b]) => cmp(a, b)),
  }));
  const contexts = policy && fitContextVotes(training.rows, policy);
  let runtime = await readFile(new URL("./text-route-runtime.mjs", import.meta.url), "utf8");
  if (contexts) runtime += "\n" + await readFile(new URL("./text-route-context-runtime.mjs", import.meta.url), "utf8");
  function exportArtifact(call: string) {
    const artifact = { entrypoint: "route", source: runtime + "\nexport const route = " + call + ";\n" };
    if (Buffer.byteLength(artifact.source) > maxSourceBytes) {
      throw new TextRouteCapacityError("model-source-byte-limit", "Exported routing model exceeds the 256 KiB source limit.");
    }
    validateImprovementArtifact("coding", artifact);
    return json(artifact);
  }
  const textRouter = "makeTextRouter(" + JSON.stringify(classes) + ")";
  const contextual = (known: [string, string][]) => "makeContextRouter(" + textRouter + "," + JSON.stringify(known) + ",validateTicket)";
  const candidate = exportArtifact(contexts ? contextual(contexts.routes) : textRouter);
  const baseline = exportArtifact(contexts ? contextual([]) : "makeTopicRouter(" + JSON.stringify(routes) + "," + JSON.stringify(fallback) + ")");
  const receipt = { schemaVersion: 1, method: contexts ? "text-route-context@1" : "text-route-multinomial@1", ...(policy && { contextPolicy: policy }), trainingSha256: sha(training.raw),
    baselineSha256: sha(baseline), candidateSha256: sha(candidate), rows: training.rows.length, resolved: training.rows.length - unresolved, unresolved, queues: queues.size };
  return { training, ids, titles, classes, routes, fallback, contexts, policy, baseline, candidate, receipt, history: "", pending: undefined as PendingReviews | undefined };
}

type Model = Awaited<ReturnType<typeof fit>>;

function receiptBytes(model: Model) {
  return json({ ...model.receipt, ...(model.history && { unreviewedHistorySha256: sha(model.history) }),
    ...(model.pending && { pendingSha256: sha(model.pending.bytes), pending: model.pending.entries.size,
      ...(model.pending.scope === "requested" && { pendingScope: "requested" }) }) });
}

async function saveFit(workspace: string, model: Model, extra: Record<string, Buffer | string> = {}) {
  if (model.pending) verifyPendingTraining(model.pending, model.training.rows);
  const receipt = receiptBytes(model);
  const runDirectory = await writeLocalArchive(workspace, "text-route-fit", {
    "training.jsonl": model.training.raw, "baseline.json": model.baseline, "candidate.json": model.candidate, "fit.json": receipt,
    ...(model.history ? { "unreviewed.sha256": model.history } : {}),
    ...(model.pending && { "pending.sha256": model.pending.bytes }), ...extra,
  });
  return { runDirectory, fitSha256: sha(receipt), report: JSON.parse(receipt) };
}

export async function fitTextRoutes(workspace: string, trainingPath: string, contextPolicy?: TextRouteContextPolicy) {
  const policy = contextPolicy === undefined ? undefined : parseTextRouteContextPolicy(contextPolicy);
  return saveFit(workspace, await fit(await readRouteRows(trainingPath, "training", policy !== undefined), policy));
}

async function verifiedFit(fitDirectory: string, fitSha256: string) {
  const frozen = await readBounded(join(fitDirectory, "fit.json"), 4096);
  if (sha(frozen) !== fitSha256) throw new Error("Training receipt digest differs.");
  const savedReceipt = JSON.parse(frozen.toString("utf8"));
  const policy = savedReceipt.method === "text-route-context@1" ? parseTextRouteContextPolicy(savedReceipt.contextPolicy) : undefined;
  const archived = await readRouteTrainingArchive(join(fitDirectory, "training.jsonl"), policy !== undefined, Object.hasOwn(savedReceipt, "pendingSha256"));
  const model = await fit(archived, policy);
  if (Object.hasOwn(savedReceipt, "unreviewedHistorySha256")) {
    const bytes = await readBounded(join(fitDirectory, "unreviewed.sha256"), routeFileLimit);
    if (sha(bytes) !== savedReceipt.unreviewedHistorySha256 || !bytes.length || bytes.length % 130 !== 0) {
      throw new Error("Blind batch history differs from its fit receipt.");
    }
    for (let offset = 0; offset < bytes.length; offset += 130) {
      const line = bytes.toString("latin1", offset, offset + 130);
      if (!/^[a-f0-9]{64}:[a-f0-9]{64}\n$/u.test(line)) throw new Error("Invalid blind batch history entry.");
      model.ids.add(line.slice(0, 64));
      model.titles.add(line.slice(65, 129));
    }
    model.history = bytes.toString("ascii");
  }
  if (Object.hasOwn(savedReceipt, "pendingSha256")) {
    const bytes = await readBounded(join(fitDirectory, "pending.sha256"), pendingByteLimit);
    model.pending = readPending(bytes, savedReceipt.pendingSha256, model.ids, savedReceipt.pendingScope ?? "all");
    verifyPendingTraining(model.pending, model.training.rows);
  }
  const [baseline, candidate] = await Promise.all(["baseline.json", "candidate.json"].map(file =>
    readBounded(join(fitDirectory, file), routeFileLimit)));
  if (!frozen.equals(Buffer.from(receiptBytes(model))) || !baseline.equals(Buffer.from(model.baseline))
      || !candidate.equals(Buffer.from(model.candidate))) {
    throw new Error("Training data or derived candidate differs from the frozen fit.");
  }
  return model;
}

function forecast(model: Model, fitSha256: string, inputs: Batch) {
  const seen = new Set(model.titles);
  const classify = makeTextRouter(model.classes);
  const baseline = model.contexts ? classify : makeTopicRouter(model.routes, model.fallback);
  const contextDecisions: { id: string; reason: string; observations: number; leadingVotes: number }[] = [];
  const rows = inputs.rows.map((ticket) => {
    if (model.ids.has(sha(ticket.id))) throw new Error("Previously seen ID reused at prediction: " + ticket.id + ".");
    registerTitle(seen, ticket);
    const input = ticket.topic === undefined ? { text: ticket.text } : { text: ticket.text, topic: ticket.topic };
    const textQueue = classify(input).queue;
    if (model.contexts) {
      const vote = ticket.context === undefined ? undefined : model.contexts.decisions.get(ticket.context);
      contextDecisions.push({ id: ticket.id, reason: vote?.reason ?? (ticket.context === undefined ? "missing-context" : "unseen-context"),
        observations: vote?.observations ?? 0, leadingVotes: vote?.leadingVotes ?? 0 });
      return { id: ticket.id, baseline: textQueue, candidate: vote?.selectedQueue ?? textQueue };
    }
    return { id: ticket.id, baseline: baseline(input).queue, candidate: textQueue };
  });
  const predictions = json({ schemaVersion: 1, method: "text-route-predictions@1", fitSha256, inputSha256: sha(inputs.raw), rows });
  if (Buffer.byteLength(predictions) > routeFileLimit) throw new Error("Predictions exceed the 8 MiB packet limit.");
  const predictionsSha256 = sha(predictions);
  const decisions = model.contexts ? json({ schemaVersion: 1, predictionsSha256, rows: contextDecisions }) : undefined;
  return { predictions, predictionsSha256, rows, decisions };
}

export async function predictTextRoutes(workspace: string, fitDirectory: string, fitSha256: string, inputPath: string) {
  const model = await verifiedFit(fitDirectory, fitSha256);
  const inputs = await readRouteRows(inputPath, "tickets", !!model.contexts);
  const { predictions, predictionsSha256, rows, decisions } = forecast(model, fitSha256, inputs);
  const vocabulary = new Set(model.classes.flatMap(cls => cls.terms.map(([term]) => term)));
  const featureOverlap = textRouteOverlap(model.training.rows, inputs.rows, vocabulary);
  const overlap = json({ schemaVersion: 1, predictionsSha256, featureOverlap });
  const runDirectory = await writeLocalArchive(workspace, "text-route-predict", {
    ...(decisions && { "context-decisions.json": decisions }),
    "tickets.jsonl": inputs.raw, "predictions.json": predictions, "feature-overlap.json": overlap,
  });
  return { runDirectory, predictionsSha256, rows: rows.length, ...(decisions && { contextDecisionsSha256: sha(decisions) }), featureOverlap, featureOverlapSha256: sha(overlap) };
}

async function refitRows(parent: Model, rows: RouteRow[], retainsPending: boolean) {
  if (rows.length > routeRowLimit) throw new TextRouteCapacityError("training-row-limit", "Too many cumulative text routing records.");
  const raw = Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  checkTrainingBytes(raw, rows, retainsPending);
  return fit({ raw, rows }, parent.policy);
}

export async function updateTextRoutes(workspace: string, fitDirectory: string, parentFitSha256: string,
  predictionDirectory: string, predictionsSha256: string, labelsPath: string, labelsSha256: string, retainPending: boolean | "requested" = false) {
  if (typeof retainPending !== "boolean" && retainPending !== "requested") throw new Error("Invalid pending review option.");
  const parent = await verifiedFit(fitDirectory, parentFitSha256);
  const tickets = await readRouteRows(join(predictionDirectory, "tickets.jsonl"), "tickets", !!parent.contexts);
  const saved = await readBounded(join(predictionDirectory, "predictions.json"), routeFileLimit);
  const replayed = forecast(parent, parentFitSha256, tickets);
  if (replayed.predictionsSha256 !== predictionsSha256 || !saved.equals(Buffer.from(replayed.predictions))) {
    throw new Error("Blind predictions do not replay from the given parent and tickets.");
  }
  if (replayed.decisions) {
    const decisions = await readBounded(join(predictionDirectory, "context-decisions.json"), routeFileLimit);
    if (!decisions.equals(Buffer.from(replayed.decisions))) throw new Error("Context decisions differ from replayed predictions.");
  }
  const scope = retainPending === true ? "all" : retainPending || parent.pending?.scope;
  const labels = await readRouteRows(labelsPath, "labels", false, scope !== undefined);
  if (sha(labels.raw) !== labelsSha256) throw new Error("Review labels digest differs.");
  const reviews = new Map(labels.rows.map(({ id, queue }) => [id, queue]));
  const reviewed = tickets.rows.filter(({ id }) => reviews.has(id)).map(row => ({ ...row, queue: reviews.get(row.id) }));
  if (reviewed.length !== labels.rows.length) throw new Error("Review labels include an ID outside the frozen predictions.");
  const skipped = tickets.rows.filter(row => !reviews.has(row.id));
  if (parent.history.length + skipped.length * 130 > routeFileLimit) throw new Error("Blind batch history exceeds the 8 MiB limit.");
  const child = await refitRows(parent, [...parent.training.rows, ...reviewed], scope !== undefined);
  child.history = parent.history + skipped.map(row => sha(row.id) + ":" + titleDigest(row) + "\n").join("");
  if (scope) child.pending = retainReviews(parent.pending, tickets.rows, reviews, predictionsSha256, scope);
  const update = json({ schemaVersion: 1, method: "text-route-refit@1", parentFitSha256, predictionsSha256,
    labelsSha256, childFitSha256: sha(receiptBytes(child)), predicted: tickets.rows.length, reviewed: reviewed.length,
    resolved: reviewed.filter(row => row.queue !== null).length });
  return { ...await saveFit(workspace, child, { "update.json": update, "labels.jsonl": labels.raw }), updateSha256: sha(update) };
}

export async function applyLateTextRouteReviews(workspace: string, fitDirectory: string, parentFitSha256: string,
  predictionDirectory: string, predictionsSha256: string, labelsPath: string, labelsSha256: string) {
  const parent = await verifiedFit(fitDirectory, parentFitSha256);
  if (!parent.pending) throw new Error("This fit did not retain pending reviews.");
  const saved = await readBounded(join(predictionDirectory, "predictions.json"), routeFileLimit);
  if (sha(saved) !== predictionsSha256) throw new Error("Frozen prediction packet digest differs.");
  const packet = parseTextRoutePredictions(saved);
  const tickets = await readRouteRows(join(predictionDirectory, "tickets.jsonl"), "tickets", !!parent.contexts);
  if (sha(tickets.raw) !== packet.inputSha256 || tickets.rows.length !== packet.rows.length
      || tickets.rows.some((row, i) => row.id !== packet.rows[i].id)) {
    throw new Error("Frozen tickets differ from the original prediction packet.");
  }
  const labels = await readRouteRows(labelsPath, "labels", false, true);
  if (sha(labels.raw) !== labelsSha256) throw new Error("Late review labels digest differs.");
  if (!labels.rows.length || labels.rows.some(row => typeof row.queue !== "string")) {
    throw new Error("Late reviews must include one or more resolved labels.");
  }
  const reviews = new Map(labels.rows.map(row => [row.id, row.queue]));
  const remaining = new Map(parent.pending.entries);
  const training = [...parent.training.rows];
  const positions = new Map(training.map((row, i) => [row.id, i]));
  const history = new Set(parent.history.split("\n").filter(Boolean));
  const reviewed: RouteRow[] = [];
  for (const ticket of tickets.rows) {
    if (!reviews.has(ticket.id)) continue;
    const id = sha(ticket.id);
    const proof = remaining.get(id);
    if (proof?.predictionsSha256 !== predictionsSha256 || proof.ticketSha256 !== ticketDigest(ticket)) {
      throw new Error("Ticket has no outstanding review for this packet and fit.");
    }
    const row = { ...ticket, queue: reviews.get(ticket.id) };
    const position = positions.get(ticket.id);
    if (position === undefined) {
      if (!history.delete(id + ":" + titleDigest(ticket))) throw new Error("Missing pending ticket history.");
      training.push(row);
    } else {
      training[position] = row;
    }
    remaining.delete(id);
    reviewed.push(row);
  }
  const resolved = reviewed.length;
  if (resolved !== labels.rows.length) throw new Error("Late review labels include an ID outside the original packet.");
  let child: Model;
  try {
    child = await refitRows(parent, training, true);
  } catch (err) {
    if (!(err instanceof TextRouteCapacityError)) throw err;
    const reviewedRows = reviewed.map(row => JSON.stringify(row) + "\n").join("");
    const report = { schemaVersion: 1, method: "text-route-reviewed-evidence@1", reason: err.reason,
      parentFitSha256, predictionsSha256, inputSha256: packet.inputSha256, labelsSha256,
      reviewedRowsSha256: sha(reviewedRows), resolved };
    const receipt = json(report);
    const runDirectory = await writeLocalArchive(workspace, "text-route-review", {
      "labels.jsonl": labels.raw, "reviewed-rows.jsonl": reviewedRows, "review.json": receipt,
    });
    return { status: "reviews-recorded" as const, reason: err.reason, runDirectory, reviewSha256: sha(receipt), report };
  }
  child.history = history.size ? [...history].join("\n") + "\n" : "";
  child.pending = freezePending(remaining, parent.pending.scope);
  const update = json({ schemaVersion: 1, method: "text-route-late-review@1", parentFitSha256, predictionsSha256,
    labelsSha256, childFitSha256: sha(receiptBytes(child)), resolved });
  return { ...await saveFit(workspace, child, { "update.json": update, "labels.jsonl": labels.raw }), updateSha256: sha(update) };
}
