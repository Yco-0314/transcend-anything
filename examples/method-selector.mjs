import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

// Source checkouts and installed packages share TA's bounded receipt reader.
const source = existsSync(new URL("../src/learned-rule-input.ts", import.meta.url));
const modulePath = name => source ? `../src/${name}.ts` : `../dist/${name}.js`;
const { shape, digest, maxFileBytes, maxRows } = await import(modulePath("learned-rule-input"));
const { parseExactIntegerJson } = await import(modulePath("exact-integer-json"));
const { readBounded } = await import(modulePath("local-archive"));

const method = "paired-selector@1";
const categoricalMethod = "categorical-selector@1";
const defaultFeatures = ["width32", "seenRoute", "sameRoute"];
const actions = ["reset", "inherit"];
const histories = ["frozen", "cumulative", "recent"];
const scoreKeys = ["failures", "calls", "frames"];
const treeKeys = [...scoreKeys, "splits", "inheritContexts"];
const maxCost = Math.floor(Number.MAX_SAFE_INTEGER / maxRows);
const decoder = new TextDecoder("utf-8", { fatal: true });
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

async function read(path, limit) {
  const raw = await readBounded(path, limit);
  return { value: parseExactIntegerJson(decoder.decode(raw), path), raw };
}

function checkFeatures(features) {
  requireValue(Array.isArray(features) && features.length >= 1 && features.length <= 8 &&
    features.every(f => typeof f === "string" && /^[a-z][a-zA-Z0-9_]{0,31}$/u.test(f)) &&
    new Set(features).size === features.length, "Expected 1–8 distinct boolean feature names.");
}

function contextIndex(context, features) {
  shape(context, features);
  let index = 0;
  for (const [i, key] of features.entries()) {
    requireValue(typeof context[key] === "boolean", "Expected boolean context values.");
    if (context[key]) index += 2 ** i;
  }
  return index;
}

function natural(value, max) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function zero() {
  return { failures: 0, calls: 0, frames: 0 };
}

function add(left, right) {
  left.failures += right.failures;
  left.calls += right.calls;
  left.frames += right.frames;
}

function validId(id) {
  return typeof id === "string" && id.isWellFormed() && id.trim() && Buffer.byteLength(id) <= 256;
}

function loss({ qualified, calls, frames }) {
  return { failures: Number(!qualified), calls, frames };
}

function fitBuckets(rows, features, seen = new Set()) {
  const buckets = Array.from({ length: 2 ** features.length }, (_, index) => ({ index, reset: zero(), inherit: zero() }));
  for (const row of rows) {
    shape(row, ["id", "context", ...actions]);
    requireValue(validId(row.id) && !seen.has(row.id), "Expected distinct nonempty review identifiers.");
    seen.add(row.id);
    const bucket = buckets[contextIndex(row.context, features)];
    for (const action of actions) {
      const { qualified, calls, frames } = shape(row[action], ["qualified", "calls", "frames"]);
      requireValue(typeof qualified === "boolean" && natural(calls, maxCost) && natural(frames, maxCost),
        "Expected reviewed qualification and bounded integer costs for each method.");
      add(bucket[action], loss(row[action]));
    }
  }
  return buckets;
}

function better(candidate, best, keys = treeKeys) {
  for (const key of keys) {
    if (candidate[key] !== best[key]) return candidate[key] < best[key];
  }
  return false;
}

// The additive objective allows each child to be minimized independently. Only
// the fixed-size context table enters the search; each reviewed row is read once.
function learn(buckets, remaining, features, depth) {
  let best;
  for (const action of actions) {
    const leaf = { ...zero(), tree: { action }, splits: 0, inheritContexts: action === "inherit" ? buckets.length : 0 };
    for (const bucket of buckets) add(leaf, bucket[action]);
    if (!best || better(leaf, best)) best = leaf;
  }
  if (depth === 0) return best;
  for (const i of remaining) {
    const children = [[], []];
    for (const bucket of buckets) children[(bucket.index >> i) & 1].push(bucket);
    const available = remaining.filter(j => j !== i);
    const [no, yes] = children.map(child => learn(child, available, features, depth - 1));
    const branch = { failures: no.failures + yes.failures, calls: no.calls + yes.calls,
      frames: no.frames + yes.frames, splits: 1 + no.splits + yes.splits,
      inheritContexts: no.inheritContexts + yes.inheritContexts, tree: { feature: features[i], no: no.tree, yes: yes.tree } };
    if (better(branch, best)) best = branch;
  }
  return best;
}

async function fit(path) {
  const { raw, value } = await read(path, maxFileBytes);
  const features = value?.features === undefined ? defaultFeatures : value.features;
  shape(value, value?.features === undefined ? ["schemaVersion", "rows"] : ["schemaVersion", "features", "rows"]);
  requireValue(value.schemaVersion === 1 && Array.isArray(value.rows) && value.rows.length <= maxRows,
    "Expected version 1 and at most 8192 reviewed rows.");
  checkFeatures(features);
  const buckets = fitBuckets(value.rows, features);
  return fittedModel(learnedTree(buckets, features), features, value.rows.length, sha256(raw));
}

function learnedTree(buckets, features) {
  return learn(buckets, features.map((_, i) => i), features, 2);
}

function fittedModel({ failures, calls, frames, tree }, features, rows, trainingSha256) {
  return signedModel(method, trainingSha256, rows, features, { failures, calls, frames }, tree);
}

function signedModel(modelMethod, trainingSha256, rows, features, score, tree) {
  const model = { schemaVersion: 1, method: modelMethod, trainingSha256, rows, features, score, tree };
  return { ...model, modelSha256: sha256(JSON.stringify(model)) };
}

function preferredHistory(totals) {
  let selected = histories[0];
  for (const name of histories.slice(1)) {
    if (better(totals[name], totals[selected], scoreKeys)) selected = name;
  }
  return selected;
}

function selectorRow(row, features) {
  const orderedContext = Object.fromEntries(features.map(key => [key, row.context[key]]));
  function outcome({ qualified, calls, frames }) { return { qualified, calls, frames }; }
  return { id: row.id, context: orderedContext, reset: outcome(row.reset), inherit: outcome(row.inherit) };
}

function checkedHistory(value) {
  const { schemaVersion, features, batches } = shape(value, ["schemaVersion", "features", "batches"]);
  requireValue(schemaVersion === 1 && Array.isArray(batches) && batches.length >= 1 && batches.length <= 32,
    "Expected version 1 with 1–32 chronological review batches.");
  checkFeatures(features);
  const batchIds = new Set(), rowIds = new Set(), cohorts = new Set();
  for (const batch of batches) {
    shape(batch, ["id", "rows"]);
    requireValue(validId(batch.id) && !batchIds.has(batch.id), "Expected distinct nonempty batch identifiers.");
    batchIds.add(batch.id);
    requireValue(Array.isArray(batch.rows) && batch.rows.length > 0 && rowIds.size + batch.rows.length <= maxRows,
      "Expected nonempty batches with at most 8192 reviews in total.");
    for (const row of batch.rows) {
      requireValue(validId(row?.id) && !rowIds.has(row.id), "Expected distinct nonempty review identifiers.");
      rowIds.add(row.id);
      requireValue(!cohorts.has(digest(row.cohortSha256)), "Repeated source cohort in review history.");
      cohorts.add(row.cohortSha256);
    }
  }
  return { features, batches };
}

function rankHistory(features, batches) {
  const validation = [];
  const totals = Object.fromEntries(histories.map(name => [name, zero()]));
  const adaptiveTotals = zero();
  let seed, recent, cumulative, cumulativeBuckets;
  for (const batch of batches) {
    const rows = batch.rows;
    const current = fitBuckets(rows, features);
    if (seed) {
      // All three decisions use only history available when this batch arrived.
      const selectedBeforeReview = preferredHistory(totals);
      const prior = { frozen: seed.tree, cumulative: cumulative.tree, recent: recent.tree };
      const scores = Object.fromEntries(histories.map(name => [name, zero()]));
      for (const row of rows) {
        for (const name of histories) {
          const action = choose(prior[name], row.context);
          add(scores[name], loss(row[action]));
        }
      }
      for (const name of histories) add(totals[name], scores[name]);
      add(adaptiveTotals, scores[selectedBeforeReview]);
      validation.push({ batchId: batch.id, rows: rows.length, selectedBeforeReview, scores });
    }
    recent = learnedTree(current, features);
    if (!seed) {
      seed = recent;
      cumulative = seed;
      cumulativeBuckets = current;
    } else {
      for (const bucket of current) {
        for (const action of actions) add(cumulativeBuckets[bucket.index][action], bucket[action]);
      }
      cumulative = learnedTree(cumulativeBuckets, features);
    }
  }
  const selected = preferredHistory(totals);
  const options = { frozen: seed, recent, cumulative };
  return { selected, best: options[selected], totals, adaptiveTotals, validation };
}

function retainedRows(batches, selected) {
  if (selected === "cumulative") return batches.flatMap(batch => batch.rows);
  return (selected === "recent" ? batches.at(-1) : batches[0]).rows;
}

async function adapt(path) {
  const { raw, value } = await read(path, maxFileBytes);
  const { features, batches } = checkedHistory(value);
  const paired = batches.map(batch => ({ id: batch.id, rows: batch.rows.map(row => {
    shape(row, ["id", "cohortSha256", "context", ...actions]);
    const { cohortSha256, ...pair } = row;
    return pair;
  }) }));
  const { selected, best, totals, adaptiveTotals, validation } = rankHistory(features, paired);
  const retained = retainedRows(paired, selected);
  const packet = { schemaVersion: 1, features, rows: retained.map(row => selectorRow(row, features)) };
  const model = fittedModel(best, features, retained.length, sha256(JSON.stringify(packet)));
  return { schemaVersion: 1, method: "prequential-selector@1", historySha256: sha256(raw), selected,
    totals, adaptiveTotals, validation, model };
}

function boundedLoss({ failures, calls, frames }, sharedUnknown) {
  return { failureBounds: { min: failures, max: failures + sharedUnknown }, calls, frames };
}

function boundedStrategies(scores, unknown) {
  return Object.fromEntries(histories.map(name => [name, boundedLoss(scores[name], unknown)]));
}

async function adaptLabels(path) {
  const { raw, value } = await read(path, maxFileBytes);
  const { features, batches } = checkedHistory(value);
  const reviews = { rows: 0, known: 0, unreviewedAgreements: 0, required: [] };
  const normalized = batches.map(batch => ({ id: batch.id, rows: batch.rows.map(row => {
    shape(row, ["id", "cohortSha256", "context", ...actions, "truth"]);
    requireValue(row.truth === null || validId(row.truth), "Expected a categorical truth or null.");
    contextIndex(row.context, features);
    const context = Object.fromEntries(features.map(f => [f, row.context[f]]));
    function prediction(action) {
      const { prediction, calls, frames } = shape(row[action], ["prediction", "calls", "frames"]);
      requireValue(validId(prediction) && natural(calls, maxCost) && natural(frames, maxCost),
        "Expected a categorical prediction and bounded integer costs.");
      return { prediction, calls, frames };
    }
    const reset = prediction("reset"), inherit = prediction("inherit");
    reviews.rows++;
    if (row.truth !== null) reviews.known++;
    else if (reset.prediction === inherit.prediction) reviews.unreviewedAgreements++;
    else reviews.required.push(row.id);
    return { id: row.id, cohortSha256: row.cohortSha256, context, reset, inherit, truth: row.truth };
  }) }));
  const header = { schemaVersion: 1, method: "categorical-review-selector@1", historySha256: sha256(raw) };
  if (reviews.required.length) return { ...header, status: "needs-review", reviews };

  // Every remaining unknown adds the same zero or one error to all policies.
  // Rank with that common offset removed, keeping both action costs on every row.
  const paired = normalized.map(batch => ({ id: batch.id, rows: batch.rows.map(row => {
    function outcome({ prediction, calls, frames }) {
      return { qualified: row.truth === null || row.truth === prediction, calls, frames };
    }
    return { id: row.id, context: row.context, reset: outcome(row.reset), inherit: outcome(row.inherit) };
  }) }));
  const { selected, best, totals, adaptiveTotals, validation } = rankHistory(features, paired);
  const countUnknown = rows => rows.reduce((n, row) => n + Number(row.truth === null), 0);
  const retained = retainedRows(normalized, selected);
  const training = { schemaVersion: 1, features, rows: retained };
  const model = signedModel(categoricalMethod, sha256(JSON.stringify(training)), retained.length, features,
    boundedLoss(best, countUnknown(retained)), best.tree);
  const heldOutUnknown = reviews.unreviewedAgreements - countUnknown(normalized[0].rows);
  return { ...header, status: "ready", reviews, selected, totals: boundedStrategies(totals, heldOutUnknown),
    adaptiveTotals: boundedLoss(adaptiveTotals, heldOutUnknown),
    validation: validation.map((fold, index) => ({ ...fold,
      scores: boundedStrategies(fold.scores, countUnknown(normalized[index + 1].rows)) })), model };
}

function checkTree(tree, available, depth) {
  if (Object.hasOwn(tree ?? {}, "action")) {
    shape(tree, ["action"]);
    requireValue(actions.includes(tree.action), "Unknown selection action.");
    return { action: tree.action };
  }
  shape(tree, ["feature", "no", "yes"]);
  requireValue(depth > 0 && available.includes(tree.feature), "Invalid split or depth.");
  const next = available.filter(f => f !== tree.feature);
  return { feature: tree.feature, no: checkTree(tree.no, next, depth - 1), yes: checkTree(tree.yes, next, depth - 1) };
}

async function select(fitPath, contextPath) {
  const { value } = await read(fitPath, 64 * 1024);
  shape(value, ["schemaVersion", "method", "trainingSha256", "rows", "features", "score", "tree", "modelSha256"]);
  const { schemaVersion, trainingSha256, rows, features } = value;
  requireValue(schemaVersion === 1 && [method, categoricalMethod].includes(value.method) && natural(rows, maxRows), "Invalid fitted model.");
  digest(trainingSha256);
  checkFeatures(features);
  let score;
  if (value.method === categoricalMethod) {
    const { failureBounds, calls, frames } = shape(value.score, ["failureBounds", "calls", "frames"]);
    const { min, max } = shape(failureBounds, ["min", "max"]);
    requireValue(natural(max, rows) && natural(min, max), "Invalid categorical failure bounds.");
    score = { failureBounds: { min, max }, calls, frames };
  } else {
    const { failures, calls, frames } = shape(value.score, ["failures", "calls", "frames"]);
    requireValue(natural(failures, rows), "Invalid failures in fitted model.");
    score = { failures, calls, frames };
  }
  requireValue(natural(score.calls, maxCost * rows) && natural(score.frames, maxCost * rows), "Invalid score in fitted model.");
  const tree = checkTree(value.tree, features, 2);
  const model = { schemaVersion, method: value.method, trainingSha256, rows, features, score, tree };
  requireValue(sha256(JSON.stringify(model)) === digest(value.modelSha256), "Fitted model digest differs.");
  const { value: context } = await read(contextPath, 64 * 1024);
  contextIndex(context, features);
  const path = [];
  const action = choose(tree, context, path);
  return { schemaVersion: 1, action, path, modelSha256: value.modelSha256 };
}

function choose(tree, context, path) {
  let node = tree;
  while (Object.hasOwn(node, "feature")) {
    const value = context[node.feature];
    path?.push({ feature: node.feature, value });
    node = value ? node.yes : node.no;
  }
  return node.action;
}

try {
  const [command, ...args] = process.argv.slice(2);
  let report;
  if (command === "fit" && args.length === 1) report = await fit(args[0]);
  else if (command === "adapt" && args.length === 1) report = await adapt(args[0]);
  else if (command === "adapt-labels" && args.length === 1) {
    report = await adaptLabels(args[0]);
    if (report.status === "needs-review") process.exitCode = 1;
  }
  else if (command === "select" && args.length === 2) report = await select(...args);
  else throw new Error("Usage: method-selector.mjs fit TRAIN.json | select TRAINED.json CONTEXT.json | adapt HISTORY.json | adapt-labels HISTORY.json");
  console.log(JSON.stringify(report));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
