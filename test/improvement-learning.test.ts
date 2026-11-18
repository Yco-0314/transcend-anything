import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runImprovementLearning } from "../src/improvement-learning.ts";

const actions = ["manual", "regional"];
const fixture = new URL("../fixtures/improvement-learning/campaign.json", import.meta.url);
const artifact = (queue: string) => ({ defaultQueue: queue, rules: [] });
const scenario = (id: string, suffix: string, expected = "regional", protectedCase = false) => ({
  id: `${id}-${suffix}`,
  input: { topic: `${id}-${suffix}` },
  expected: { queue: expected },
  protected: protectedCase,
});

function round(id: string, family: string, phase: "development" | "holdout", expected = "regional") {
  return {
    id, family, phase, kind: "workflow" as const,
    developmentCases: [scenario(id, "trial", expected)],
    cases: [scenario(id, "score", expected)],
    candidates: { manual: artifact("manual"), regional: artifact("regional") },
  };
}

function campaign() {
  return {
    schemaVersion: 1, evidence: "fixture", model: "catalog-fixture-v1", actions,
    attemptBudget: 2, deadlineMs: 1000,
    rounds: [round("seed", "support", "development"), round("transfer", "support", "holdout"),
      round("novel", "billing", "holdout")],
  };
}

async function input(t: TestContext, packet: unknown) {
  const workspace = await mkdtemp(join(tmpdir(), "ta-improvement-learning-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const path = join(workspace, "campaign.json");
  const bytes = JSON.stringify(packet);
  await writeFile(path, bytes);
  return { workspace, path, bytes };
}

test("matched arms charge all trials and isolate inherited state across held-out rounds", async (t) => {
  const { workspace, path, bytes } = await input(t, campaign());
  const report = await runImprovementLearning(workspace, path);
  const { fixed, reset, learning } = report.arms;

  assert.equal(report.evidence, "fixture");
  assert.deepEqual(report.families, { development: ["support"], holdoutSeen: ["support"], holdoutUnseen: ["billing"] });
  assert.equal(fixed.heldOut.acceptedRounds, 0);
  assert.equal(reset.heldOut.acceptedRounds, 2);
  assert.equal(learning.heldOut.acceptedRounds, 2);
  assert.equal(reset.heldOut.totalEvaluations, 6);
  assert.equal(learning.heldOut.totalEvaluations, 4);
  assert.deepEqual(reset.rounds.map((result) => result.trials.map(({ action }) => action)),
    [["manual", "regional"], ["manual", "regional"], ["manual", "regional"]]);
  assert.deepEqual(learning.rounds.map((result) => result.trials.map(({ action }) => action)),
    [["manual", "regional"], ["regional"], ["regional"]]);
  assert.deepEqual(learning.rounds[1].inherited, learning.rounds[2].inherited);
  assert.deepEqual(learning.rounds[1].inherited.regional, { accepted: 1, rejected: 0 });
  assert.deepEqual(reset.rounds[1].inherited.regional, { accepted: 0, rejected: 0 });
  assert.equal(report.comparisons.reset.sameSelectedActions, true);
  assert.equal(report.comparisons.reset.observed, "same-acceptance-fewer-evaluations");
  assert.equal(report.comparisons.fixed.observed, "higher-acceptance");
  assert.equal(await readFile(join(report.runDirectory, "packet.json"), "utf8"), bytes);
  assert.deepEqual(JSON.parse(await readFile(join(report.runDirectory, "report.json"), "utf8")), report);
});

test("a held-out outcome never sets the learning arm’s rank for further held-out tasks", async (t) => {
  const packet = campaign();
  packet.rounds[1] = round("transfer", "support", "holdout", "manual");
  const { workspace, path } = await input(t, packet);
  const report = await runImprovementLearning(workspace, path);
  assert.deepEqual(report.arms.learning.rounds[1].trials.map(({ action }) => action), ["regional", "manual"]);
  assert.deepEqual(report.arms.learning.rounds[2].trials.map(({ action }) => action), ["regional"]);
});

test("leaked and missing evaluation labels fail closed before the comparison", async (t) => {
  const packet = campaign();
  packet.rounds[1].cases[0].input = packet.rounds[0].developmentCases[0].input;
  const leaked = await input(t, packet);
  await assert.rejects(runImprovementLearning(leaked.workspace, leaked.path), /case input.*reused/iu);

  const missing = campaign();
  Reflect.deleteProperty(missing.rounds[2].cases[0], "expected");
  const broken = await input(t, missing);
  await assert.rejects(runImprovementLearning(broken.workspace, broken.path), /case|expected/iu);
});

test("invalid candidates are charged and excluded from inherited evidence", async (t) => {
  const packet = campaign();
  Object.assign(packet.rounds[0].candidates, { manual: { rules: [] } });
  const { workspace, path } = await input(t, packet);
  const report = await runImprovementLearning(workspace, path);
  assert.equal(report.arms.learning.rounds[0].trials[0].status, "error");
  assert.equal(report.arms.learning.total.errors, 1);
  assert.equal(report.arms.learning.total.totalEvaluations, 7);
  assert.deepEqual(report.arms.learning.rounds[1].inherited.manual, { accepted: 0, rejected: 0 });
  assert.equal(report.comparisons.fixed.observed, "inconclusive-execution");
});

test("deeply malformed candidate JSON becomes a charged error", async (t) => {
  const packet = campaign();
  Object.assign(packet.rounds[0].candidates, { manual: "invalid-placeholder" });
  const { workspace, path, bytes } = await input(t, packet);
  await writeFile(path, bytes.replace('"invalid-placeholder"', "[".repeat(10000) + "0" + "]".repeat(10000)));
  const report = await runImprovementLearning(workspace, path);
  assert.equal(report.arms.learning.rounds[0].trials[0].status, "error");
  assert.equal(report.arms.learning.total.errors, 1);
});

test("a held-out protected regression rejects the round without a second candidate", async (t) => {
  const packet = campaign();
  packet.rounds[1].cases.push(scenario("transfer", "protected", "manual", true));
  const { workspace, path } = await input(t, packet);
  const report = await runImprovementLearning(workspace, path);
  const [round] = report.arms.learning.rounds.filter(({ phase }) => phase === "holdout");
  assert.equal(round.evaluation?.status, "rejected");
  assert.equal(round.accepted, false);
  assert.deepEqual(round.evaluation?.checks?.at(-1), { id: "transfer-protected", passed: false, protected: true });
  assert.deepEqual(round.trials.map(({ action }) => action), ["regional"]);
});

test("an unchanged search trace gives no evidence of a learning advantage", async (t) => {
  const packet = campaign();
  packet.rounds = [round("seed", "support", "development", "manual"),
    round("transfer", "support", "holdout", "manual"), round("novel", "billing", "holdout", "manual")];
  const { workspace, path } = await input(t, packet);
  const report = await runImprovementLearning(workspace, path);
  assert.equal(report.comparisons.fixed.sameSearchTrace, true);
  assert.equal(report.comparisons.reset.sameSearchTrace, true);
  assert.equal(report.comparisons.reset.observed, "identical-search");
});

test("a preregistered fixed action strengthens the fixed arm alone", async (t) => {
  const packet = JSON.parse(await readFile(fixture, "utf8"));
  const original = await input(t, packet);
  const stronger = await input(t, { ...packet, fixedAction: "route-by-request" });
  const baseline = await runImprovementLearning(original.workspace, original.path);
  const report = await runImprovementLearning(stronger.workspace, stronger.path);
  const traces = (arm: typeof report.arms.reset) => arm.rounds.map(({ trials }) => trials.map(({ action }) => action));

  assert.equal(report.fixedAction, "route-by-request");
  assert.equal(report.arms.fixed.heldOut.acceptedRounds, 2);
  assert.equal(report.arms.fixed.heldOut.totalEvaluations, 4);
  assert.equal(report.comparisons.fixed.observed, "identical-search");
  assert.deepEqual(traces(report.arms.reset), traces(baseline.arms.reset));
  assert.deepEqual(traces(report.arms.learning), traces(baseline.arms.learning));
  const invalid = await input(t, { ...packet, fixedAction: "undeclared" });
  await assert.rejects(runImprovementLearning(invalid.workspace, invalid.path), /fixed action/iu);
});

test("data quality campaigns compare inherited search with frozen baselines and preserve protected outcomes", async (t) => {
  const packet = JSON.parse(await readFile(new URL("../fixtures/improvement-learning/data-quality-campaign.json", import.meta.url), "utf8"));
  const strongInput = await input(t, packet);
  const weakInput = await input(t, { ...packet, fixedAction: "require-batch-id" });
  const report = await runImprovementLearning(strongInput.workspace, strongInput.path);
  const weak = await runImprovementLearning(weakInput.workspace, weakInput.path);
  const { fixed, reset, learning } = report.arms;

  assert.equal(report.evidence, "fixture");
  assert.deepEqual(report.families, { development: ["warehouse-receiving"], holdoutSeen: ["warehouse-receiving"],
    holdoutUnseen: ["supplier-returns"] });
  assert.deepEqual([weak.arms.fixed, fixed, reset, learning].map(({ heldOut }) =>
    [heldOut.acceptedRounds, heldOut.totalEvaluations]), [[0, 2], [2, 4], [2, 6], [2, 4]]);
  assert.equal(weak.comparisons.fixed.observed, "higher-acceptance");
  assert.equal(report.comparisons.fixed.observed, "identical-search");
  assert.equal(report.comparisons.reset.observed, "same-acceptance-fewer-evaluations");
  assert.deepEqual(learning.rounds.slice(1).map(({ kind, evaluation }) => [kind, evaluation?.checks?.map(({ passed, protected: guarded }) =>
    [passed, guarded])]), [["data-quality", [[true, true], [true, true], [true, false]]],
    ["data-quality", [[true, true], [true, true], [true, false]]]]);
});

test("a trial that exceeds the shared deadline cannot become a learned success", async (t) => {
  const packet = campaign();
  Reflect.set(packet.rounds[0], "kind", "coding");
  packet.deadlineMs = 1000;
  Object.assign(packet.rounds[0].candidates, {
    manual: { entrypoint: "run", source: "export function run() { while (true) {} }" },
    regional: { entrypoint: "run", source: "export function run() { return { queue: 'regional' } }" },
  });
  const { workspace, path } = await input(t, packet);
  const report = await runImprovementLearning(workspace, path);
  assert.equal(report.arms.learning.rounds[0].trials[0].status, "timeout");
  assert.equal(report.arms.learning.total.timeouts, 1);
  assert.deepEqual(report.arms.learning.rounds[1].inherited.manual, { accepted: 0, rejected: 0 });
  assert.equal(report.comparisons.reset.observed, "inconclusive-execution");
});
