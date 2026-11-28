import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const program = fileURLToPath(new URL("../examples/method-selector.mjs", import.meta.url));
const features = ["repeated", "large", "local"];
const cost = (qualified: boolean, calls: number, frames: number) => ({ qualified, calls, frames });

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ta-method-selector-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    file(name: string, value: unknown) {
      const path = join(root, name);
      writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
      return path;
    },
    run(...args: string[]) {
      return spawnSync(process.execPath, [program, ...args], { encoding: "utf8" });
    },
  };
}

const contexts = Array.from({ length: 8 }, (_, i) =>
  Object.fromEntries(features.map((feature, j) => [feature, Boolean(i & (1 << j))])));

test("learns two-level splits from paired business workflow outcomes and selects before review", t => {
  const w = workspace(t);
  const rows = contexts.map((context, i) => {
    const prefer = context.repeated ? context.large : context.local;
    // Calls favor inherit everywhere, but a failed workflow must rank last.
    return { id: "receipt-" + i, context, reset: cost(true, 2, 3), inherit: cost(prefer, 1, 1000) };
  });
  const train = w.file("train", { schemaVersion: 1, features, rows });
  const fitted = w.run("fit", train);
  assert.equal(fitted.status, 0, fitted.stderr);
  const model = JSON.parse(fitted.stdout);
  assert.deepEqual(model.score, { failures: 0, calls: 12, frames: 4012 });
  assert.deepEqual(model.tree, { feature: "repeated",
    no: { feature: "local", no: { action: "reset" }, yes: { action: "inherit" } },
    yes: { feature: "large", no: { action: "reset" }, yes: { action: "inherit" } } });
  const archived = w.file("model", JSON.stringify(model, Object.keys(model).sort()));
  // A partially reserialized tree cannot serve as a valid model.
  assert.equal(w.run("select", archived, w.file("context", contexts[0])).status, 2);
  const full = w.file("model", model);
  for (const context of contexts) {
    const run = w.run("select", full, w.file("context", context));
    assert.equal(run.status, 0, run.stderr);
    const choice = JSON.parse(run.stdout);
    const second = context.repeated ? "large" : "local";
    assert.deepEqual(choice, { schemaVersion: 1, modelSha256: model.modelSha256,
      action: context[second] ? "inherit" : "reset",
      path: [{ feature: "repeated", value: context.repeated }, { feature: second, value: context[second] }] });
  }
});

test("matches an independent enumeration of every depth-two policy on conflicting reviewed outcomes", t => {
  const w = workspace(t);
  const rows = Array.from({ length: 97 }, (_, i) => ({
    id: String(i), context: contexts[(13 * i) % 8],
    reset: cost((i % 11) > 0, (i * 17) % 4, 9 + i % 17),
    inherit: cost((i % 13) > 0, (i * 7) % 3, 2 + i % 11),
  }));
  type Rule = (ctx: Record<string, boolean>) => "reset" | "inherit";
  function enumerate(names: string[], depth: number): Rule[] {
    const out: Rule[] = [() => "reset", () => "inherit"];
    if (depth > 0) for (const f of names) {
      const children = enumerate(names.filter(other => other !== f), depth - 1);
      for (const yes of children) for (const no of children) out.push(ctx => ctx[f] ? yes(ctx) : no(ctx));
    }
    return out;
  }
  const scores = enumerate(features, 2).map(policy => rows.reduce((acc, row) => {
    const result = row[policy(row.context)];
    return [acc[0] + Number(!result.qualified), acc[1] + result.calls, acc[2] + result.frames];
  }, [0, 0, 0])).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const trained = JSON.parse(w.run("fit", w.file("training", { schemaVersion: 1, rows, features })).stdout);
  assert.deepEqual(Object.values(trained.score), scores[0]);
  const renamed = rows.toReversed().map((row, i) => ({ ...row, id: "new-" + i }));
  const again = JSON.parse(w.run("fit", w.file("training", { schemaVersion: 1, rows: renamed, features })).stdout);
  assert.deepEqual(again.tree, trained.tree);
});

test("empty and tied data choose reset; corrupt models and incomplete pairs fail closed", t => {
  const w = workspace(t);
  const context = { width32: true, sameRoute: true, seenRoute: true };
  const row = { id: "one", context, reset: cost(true, 2, 2), inherit: cost(true, 2, 2) };
  for (const rows of [[], [row]]) {
    const model = JSON.parse(w.run("fit", w.file("train", { schemaVersion: 1, rows })).stdout);
    assert.deepEqual(model.tree, { action: "reset" });
    assert.deepEqual(model.features, ["width32", "seenRoute", "sameRoute"]);
    assert.equal(w.run("select", w.file("fit", { ...model, score: { ...model.score, calls: 123 } }),
      w.file("context", context)).status, 2);
    assert.equal(w.run("select", w.file("fit", model), w.file("context", { ...context, id: "one" })).status, 2);
  }
  const bad = [[row, row], [{ ...row, reset: null }], [{ ...row, context: { ...context, width32: 1 } }],
    [{ ...row, inherit: cost(true, -1, 0) }], [{ ...row, inherit: cost(true, 1, 0.1) }]];
  for (const rows of bad) assert.equal(w.run("fit", w.file("train", { schemaVersion: 1, rows })).status, 2);
  const duplicateKey = '{"schemaVersion":1,"rows":[],"rows":[]}';
  assert.equal(w.run("fit", w.file("train", duplicateKey)).status, 2);
});

const historyFeatures = ["constructor"];
const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");

function labelBatch(id: string, reset: string, inherit: string, truth: string | null) {
  return { id, rows: [{ id: "case-" + id, cohortSha256: digest(id), context: { constructor: true },
    reset: { prediction: reset, calls: 3, frames: 0 }, inherit: { prediction: inherit, calls: 1, frames: 5 }, truth }] };
}

test("asks only for unreviewed disagreements and validates the entire pending intake", t => {
  const w = workspace(t);
  const batches = [labelBatch("first", "a", "a", null), labelBatch("next", "a", "b", null)];
  const run = (b: unknown) => w.run("adapt-labels", w.file("labeled", { schemaVersion: 1, features: historyFeatures, batches: b }));
  const pending = run(batches);
  assert.equal(pending.status, 1, pending.stderr);
  const report = JSON.parse(pending.stdout);
  assert.equal(report.status, "needs-review");
  assert.deepEqual(report.reviews, { rows: 2, known: 0, unreviewedAgreements: 1, required: ["case-next"] });
  assert.equal(report.model, undefined);
  assert.equal(report.totals, undefined);
  for (const bad of [
    [...batches, batches[0]],
    [...batches, { id: "other", rows: [{ ...batches[1].rows[0], id: "other" }] }],
    [batches[1], labelBatch("bad", "", "b", null)],
    [batches[1], labelBatch("bad", "a", "b", "x".repeat(257))],
    [batches[1], { id: "negative", rows: [{ ...batches[0].rows[0], reset: { prediction: "a", calls: -1, frames: 0 } }] }],
  ]) assert.equal(run(bad).status, 2);
});

test("unknown shared errors bound absolute failures without erasing unequal action costs", t => {
  const w = workspace(t);
  const batches = [labelBatch("initial", "blue", "blue", null), labelBatch("shared-error", "red", "red", "blue"),
    labelBatch("later", "red", "red", null)];
  const raw = JSON.stringify({ schemaVersion: 1, features: historyFeatures, batches });
  const run = w.run("adapt-labels", w.file("labeled", raw));
  assert.equal(run.status, 0, run.stderr);
  const r = JSON.parse(run.stdout);
  assert.equal(r.status, "ready");
  assert.equal(r.historySha256, digest(raw));
  assert.equal(r.selected, "frozen");
  assert.deepEqual(r.adaptiveTotals, { failureBounds: { min: 1, max: 2 }, calls: 2, frames: 10 });
  assert.deepEqual(r.validation[1].scores.recent, { failureBounds: { min: 0, max: 1 }, calls: 1, frames: 5 });
  assert.deepEqual(r.model.score, { failureBounds: { min: 0, max: 1 }, calls: 1, frames: 5 });
  const choose = (model: unknown) => w.run("select", w.file("model", model), w.file("query", { constructor: true }));
  assert.equal(JSON.parse(choose(r.model).stdout).action, "inherit");
  const edited = structuredClone(r.model);
  edited.score.failureBounds.max = 0;
  assert.equal(choose(edited).status, 2);
  const observed = JSON.parse(raw);
  observed.batches[0].rows[0].truth = "other";
  const revealed = JSON.parse(w.run("adapt-labels", w.file("observed", observed)).stdout);
  assert.deepEqual(revealed.model.tree, r.model.tree);
  assert.deepEqual(revealed.model.score.failureBounds, { min: 1, max: 1 });
  assert.notEqual(revealed.model.trainingSha256, r.model.trainingSha256);
});

function review(id: string, signal: boolean, chooseReset: boolean) {
  return { id, cohortSha256: digest(id), context: { constructor: signal },
    reset: cost(chooseReset, 1, 4), inherit: cost(!chooseReset, 0, 2) };
}
function historyBatch(id: string, outcomes: [boolean, boolean][]) {
  return { id, rows: outcomes.map(([signal, reset], i) => review(id + i, signal, reset)) };
}

test("adapt ranks histories by their choices before each reviewed batch, then exports a directly usable model", t => {
  const w = workspace(t);
  const first = historyBatch("__proto__", [[false, true], [true, true], [false, true], [true, true]]);
  const second = historyBatch("constructor", [[false, false], [true, false]]);
  const third = historyBatch("phase3", [[true, false]]);
  const batches = [first, second, third];
  const raw = JSON.stringify({ schemaVersion: 1, features: historyFeatures, batches }, null, 2);
  function adapt(input: string) {
    const run = w.run("adapt", w.file("history", input));
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  }
  const report = adapt(raw);
  assert.equal(report.method, "prequential-selector@1");
  assert.equal(report.historySha256, digest(raw));
  assert.equal(report.selected, "recent");
  const seedChoices = { failures: 2, calls: 2, frames: 8 };
  const stale = { failures: 1, calls: 1, frames: 4 };
  const current = { failures: 0, calls: 0, frames: 2 };
  assert.deepEqual(report.validation, [
    { batchId: second.id, rows: 2, selectedBeforeReview: "frozen", scores: { frozen: seedChoices, cumulative: seedChoices, recent: seedChoices } },
    { batchId: third.id, rows: 1, selectedBeforeReview: "frozen", scores: { frozen: stale, cumulative: stale, recent: current } },
  ]);
  assert.deepEqual(report.totals.recent, { failures: 2, calls: 2, frames: 10 });
  assert.deepEqual(report.adaptiveTotals, { failures: 3, calls: 3, frames: 12 });
  const rows = third.rows.map(({ id, context, reset, inherit }) => ({ id, context, reset, inherit }));
  const direct = w.run("fit", w.file("selected-training", { schemaVersion: 1, features: historyFeatures, rows }));
  assert.deepEqual(report.model, JSON.parse(direct.stdout));
  assert.equal(JSON.parse(w.run("select", w.file("model", report.model), w.file("next", { constructor: false })).stdout).action, "inherit");
  const prefix = adapt(JSON.stringify({ schemaVersion: 1, features: historyFeatures, batches: [first, second] }));
  assert.equal(prefix.selected, "frozen");
  assert.deepEqual(prefix.validation, report.validation.slice(0, 1));
  const extended = adapt(JSON.stringify({ schemaVersion: 1, features: historyFeatures,
    batches: [...batches, historyBatch("phase4", [[false, true]])] }));
  assert.deepEqual(extended.validation.slice(0, 2), report.validation);
  assert.equal(extended.validation[2].selectedBeforeReview, "recent");
  assert.deepEqual(extended.adaptiveTotals, { failures: 4, calls: 3, frames: 14 });
  // The selected training bytes are deterministic even when the history is reserialized.
  assert.deepEqual(adapt(JSON.stringify(JSON.parse(raw), (k, v) => k === "reset" || k === "inherit"
    ? { frames: v.frames, calls: v.calls, qualified: v.qualified } : v)).model, report.model);
});

test("adapt can retain both historical contexts when neither a seed-only nor recent-only fit predicts both", t => {
  const w = workspace(t);
  const batches = [
    historyBatch("seed", [[false, true]]), historyBatch("later", [[true, false]]),
    historyBatch("check", [[true, false], [false, true]]),
  ];
  const run = w.run("adapt", w.file("history", { schemaVersion: 1, features: historyFeatures, batches }));
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.selected, "cumulative");
  assert.equal(report.model.rows, 4);
  assert.deepEqual(report.model.tree, { feature: "constructor", no: { action: "reset" }, yes: { action: "inherit" } });
});

test("adapt admits a seed alone and rejects overlapping sources or row IDs, empty batches and unsafe costs", t => {
  const w = workspace(t);
  const seed = historyBatch("seed", [[true, false]]);
  const row = seed.rows[0];
  const run = (batches: unknown[]) => w.run("adapt", w.file("history", { schemaVersion: 1, features: historyFeatures, batches }));
  const single = run([seed]);
  assert.equal(single.status, 0, single.stderr);
  const report = JSON.parse(single.stdout);
  assert.deepEqual(report.validation, []);
  assert.equal(report.selected, "frozen");
  assert.deepEqual(report.totals.frozen, { failures: 0, calls: 0, frames: 0 });
  for (const batches of [[], [{ id: "empty", rows: [] }], [seed, { ...seed, rows: [review("other", false, false)] }],
    [seed, { id: "next", rows: [{ ...row, id: "new" }] }],
    [seed, { id: "next", rows: [{ ...row, cohortSha256: digest("new") }] }],
    [seed, { id: "next", rows: [{ ...row, id: "new", cohortSha256: row.cohortSha256.toUpperCase() }] }],
    [{ id: "a", rows: [{ ...row, inherit: { ...row.inherit, qualified: null } }] }],
    [{ id: "a", rows: [{ ...row, reset: cost(true, Math.floor(Number.MAX_SAFE_INTEGER / 8192) + 1, 0) }] }],
    Array.from({ length: 33 }, (_, i) => historyBatch(String(i), [[false, true]]))]) {
    assert.equal(run(batches).status, 2);
  }
  const cap = Math.floor(Number.MAX_SAFE_INTEGER / 8192);
  const rows = Array.from({ length: 8191 }, (_, i) => ({ ...review("row" + i, false, false),
    inherit: cost(true, cap, cap), reset: cost(false, cap, cap) }));
  const boundary = run([seed, { id: "last", rows }]);
  assert.equal(boundary.status, 0, boundary.stderr);
  assert.deepEqual(JSON.parse(boundary.stdout).totals.recent, { failures: 0, calls: cap * 8191, frames: cap * 8191 });
  assert.equal(run([seed, { id: "last", rows: [...rows, review("one-too-many", false, false)] }]).status, 2);
});
