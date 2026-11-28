import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { moduleElf } from "../test/fixtures/linux-module.ts";
import { elfWithFunctionReferences } from "../test/fixtures/elf-symbols.ts";

import { verifyRelease } from "./verify-release.mjs";
import { verifyStrategyRuntime } from "./verify-strategy-runtime.mjs";
import { verifyImprovement } from "./verify-improvement.mjs";
import { verifyProductionControls } from "./verify-production-controls.mjs";
import { verifyCollectionProposal } from "./verify-collection-proposal.mjs";
import { verifyRecordLinkage } from "./verify-record-linkage.mjs";
import { verifyFeedbackWindow } from "./verify-feedback-window.mjs";
import { verifyReviewQuery } from "./verify-review-query.mjs";
import { verifyQueryBackup } from "./verify-query-backup.mjs";
import { verifyRequiredFields } from "./verify-required-fields.mjs";
import { verifyMethodComparison } from "./verify-method-comparison.mjs";
import { verifyContextRoute } from "./verify-context-route.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "ta-package-"));
const npmCli = process.env.npm_execpath;
const npm = (args, cwd) => execFileSync(npmCli ? process.execPath : "npm", npmCli ? [npmCli, ...args] : args, {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000,
});

try {
  const packagePath = process.argv[2] ? resolve(process.argv[2]) : join(scratch,
    JSON.parse(npm(["pack", "--json", "--pack-destination", scratch], project))[0].filename);
  const consumer = join(scratch, "consumer");
  const fixture = join(scratch, "input with spaces");
  await Promise.all([mkdir(consumer), mkdir(fixture)]);
  await writeFile(join(consumer, "package.json"), '{"name":"ta-consumer","private":true}');
  const source = '/* é */ import { value } from "./values.js";\nexport const result = value;\n';
  await Promise.all([
    writeFile(join(fixture, "entry.js"), source),
    writeFile(join(fixture, "values.js"), "export const value = 42;\n"),
  ]);
  npm(["install", "--no-audit", "--no-fund", "--offline", "--ignore-scripts", "--omit=optional", "--no-save", packagePath], consumer);
  const installedNames = (await readdir(join(consumer, "node_modules"))).filter((name) => !name.startsWith("."));
  assert.deepEqual(installedNames, ["transcend-anything"]);

  const ta = join(consumer, "node_modules", ".bin", "ta");
  const runTa = (args, { env, input, nodeArgs } = {}) => {
    const options = { cwd: scratch, env, input, encoding: "utf8", timeout: 180_000, maxBuffer: 8 * 1024 * 1024 };
    return nodeArgs ? spawnSync(process.execPath, [...nodeArgs, ta, ...args], options) : spawnSync(ta, args, options);
  };
  const { version } = JSON.parse(await readFile(join(consumer, "node_modules", "transcend-anything", "package.json")));
  const versionResult = runTa(["--version"]);
  assert.equal(versionResult.status, 0, versionResult.stderr);
  assert.equal(versionResult.stdout.trim(), version);
  const help = runTa(["help", "improvement-run"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--strict/u);
  const pilotWorkspace = join(scratch, "profile-smoke");
  await mkdir(pilotWorkspace);
  execFileSync("git", ["init", "--quiet", pilotWorkspace]);
  const pilotSpec = join(scratch, "profile.json");
  const pilotInput = join(scratch, "profile-input.json");
  const pilotLimits = join(scratch, "profile-limits.json");
  const workflow = { domain: "workflow", profile: "production", gate: { minPairs: 1, minAgeMs: 0 },
    artifact: { defaultQueue: "manual", rules: [] },
    cases: [{ id: "guard", input: { topic: "anchor" }, expected: { queue: "deny" }, protected: true }] };
  await Promise.all([writeFile(pilotSpec, JSON.stringify(workflow)),
    writeFile(pilotInput, JSON.stringify({ topic: true })),
    writeFile(pilotLimits, JSON.stringify({ schemaVersion: 1, windowRuns: 4, minRuns: 1, maxFailedRuns: 0, maxExecutionP95Ms: 2000 }))]);
  const pilotCall = (...args) => runTa(["--workspace", pilotWorkspace, ...args]);
  const rejectedSeed = pilotCall("improvement-init", "workflow", pilotSpec);
  assert.equal(rejectedSeed.status, 2, rejectedSeed.stderr);
  assert.match(rejectedSeed.stderr, /protected/i);
  workflow.cases[0].expected = { queue: "manual" };
  await writeFile(pilotSpec, JSON.stringify(workflow));
  const initialized = pilotCall("improvement-init", "workflow", pilotSpec);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(JSON.parse(initialized.stdout).profile, "production");
  const strict = pilotCall("improvement-run", "--strict", "workflow", pilotInput);
  assert.equal(strict.status, 1, strict.stderr);
  assert.equal(JSON.parse(strict.stdout).baseline.status, "failed");
  const health = pilotCall("improvement-health", "workflow", pilotLimits);
  assert.equal(health.status, 1, health.stderr);
  assert.deepEqual(JSON.parse(health.stdout).reasons, ["failed-run-budget"]);
  const rolloutSpec = join(scratch, "rollout-candidate.json");
  const rolloutPolicy = join(scratch, "rollout-policy.json");
  const rolloutFeedback = join(scratch, "rollout-feedback.json");
  workflow.cases.push({ id: "repair", input: { topic: "order" }, expected: { queue: "orders" } });
  await writeFile(pilotSpec, JSON.stringify(workflow));
  const rolloutSeed = pilotCall("improvement-init", "rollout", pilotSpec);
  assert.equal(rolloutSeed.status, 0, rolloutSeed.stderr);
  const parent = JSON.parse(rolloutSeed.stdout).release.id;
  await Promise.all([
    writeFile(rolloutSpec, JSON.stringify({ parent, developmentRuns: [],
      artifact: { defaultQueue: "manual", rules: [{ when: { topic: "order" }, then: { queue: "orders" } }] } })),
    writeFile(rolloutPolicy, JSON.stringify({ schemaVersion: 1, minRuns: 1, maxFailedRuns: 0,
      maxElapsedP95Ms: 30_000, maxAgeMs: 180_000 })),
    writeFile(rolloutFeedback, JSON.stringify({ source: "installed-package-verifier",
      baseline: { accepted: false, protectedPass: true }, candidate: { accepted: true, protectedPass: true } })),
    writeFile(pilotInput, JSON.stringify({ topic: "order", priority: "normal" })),
  ]);
  function rolloutCall(args, expected = 0, nodeArgs) {
    const result = runTa(["--workspace", pilotWorkspace, ...args], {nodeArgs});
    assert.equal(result.status, expected, result.stderr || result.error?.message || result.stdout);
    return expected === 2 ? result.stderr : JSON.parse(result.stdout);
  }
  const collectionProposal = await verifyCollectionProposal(scratch, rolloutCall);
  const recordLinkage = await verifyRecordLinkage(scratch, rolloutCall);
  const feedbackWindow = await verifyFeedbackWindow(scratch, rolloutCall);
  const reviewQuery = await verifyReviewQuery(scratch, rolloutCall);
  const queryBackup = await verifyQueryBackup(pilotWorkspace, reviewQuery, runTa);
  const requiredFields = await verifyRequiredFields(scratch, rolloutCall);
  const methodComparison = await verifyMethodComparison(scratch, rolloutCall);
  const trial = rolloutCall(["improvement-trial", "rollout", rolloutSpec]);
  const corpus = JSON.stringify({ topic: "dispatch", text: "  repair   requested  " }) + "\n";
  const catalog = join(scratch, "sources.json");
  await writeFile(join(scratch, "desk.jsonl"), corpus);
  await writeFile(catalog, JSON.stringify({ schemaVersion: 2, budget: 1, exploreBudget: 1,
    sources: [{ id: "desk", path: "desk.jsonl", sha256: createHash("sha256").update(corpus).digest("hex") }] }));
  const collection = rolloutCall(["improvement-collect", "rollout", catalog]);
  assert.equal(collection.report.rows.length, 1);
  assert.equal(collection.report.rows[0].text, "repair requested");
  assert.equal(collection.report.rows[0].reason, "exploration");
  assert.equal(collection.report.rows[0].suggestedQueue, null);
  const reviewPath = join(scratch, "desk-review.json");
  const reviewPacket = JSON.stringify({ schemaVersion: 1, collectionReportSha256: collection.reportSha256,
    reviewer: "package-fixture", rows: [{ id: collection.report.rows[0].id, reference: "ticket-1", outcome: "unknown" }] });
  await writeFile(reviewPath, reviewPacket);
  const review = rolloutCall(["improvement-collect-review", collection.runDirectory, scratch, reviewPath,
    createHash("sha256").update(reviewPacket).digest("hex")]);
  assert.equal(review.counts.unknown, 1);
  assert.equal(review.counts.resolved, 0);
  assert.equal(review.projectionAudit.topic.groups, 0);
  const routeFixtures = join(consumer, "node_modules", "transcend-anything", "fixtures", "text-route");
  const routeTraining = join(routeFixtures, "training.jsonl");
  const routeTickets = join(routeFixtures, "tickets.jsonl");
  const routeLabels = join(routeFixtures, "labels.jsonl");
  const routeTruth = await readFile(routeLabels);
  const fitted = rolloutCall(["text-route-fit", routeTraining]);
  // A receipt created by the original public-preview fitter must still replay.
  assert.equal(fitted.fitSha256, "aaee56f52a7809f9c340559f77a074f2c81829fa75d029cefc52f3fcc979c0ce");
  const contextRoute = await verifyContextRoute(join(routeFixtures, "context"), rolloutCall, scratch);
  const installedRoot = join(consumer, "node_modules", "transcend-anything");
  const pcmAdapter = join(installedRoot, "examples", "pcm-narrow.mjs");
  const pcmCatalog = join(scratch, "pcm-catalog.json");
  await writeFile(pcmCatalog, execFileSync(process.execPath, [pcmAdapter, "catalog", "24"]));
  const pcmPolicy = runTa(["probe-policy", pcmCatalog]);
  assert.equal(pcmPolicy.status, 0, pcmPolicy.stderr);
  assert.equal(JSON.parse(pcmPolicy.stdout).report.status, "proven");
  const pcmInput = join(scratch, "pcm-input.raw");
  const pcmOutput = join(scratch, "pcm-output.raw");
  // +0.5, -1.5 and a value above the 16-bit positive limit.
  await writeFile(pcmInput, Buffer.from("800000" + "80feff" + "ffff7f", "hex"));
  execFileSync(process.execPath, [pcmAdapter, "convert", "24", "even", pcmInput, pcmOutput]);
  assert.deepEqual(await readFile(pcmOutput), Buffer.from("0000feffff7f", "hex"));
  const repeatedPcm = join(scratch, "repeated.raw");
  await writeFile(repeatedPcm, execFileSync(process.execPath, [pcmAdapter, "repeat", "24", "2176", "3"]));
  const observedPcm = join(scratch, "observed.raw");
  await writeFile(observedPcm, Buffer.from("090009000800", "hex"));
  const contextCheck = spawnSync(process.execPath, [pcmAdapter, "check-repeat", "24", repeatedPcm, observedPcm],
    { encoding: "utf8" });
  assert.equal(contextCheck.status, 1, contextCheck.stderr);
  assert.deepEqual(JSON.parse(contextCheck.stdout).firstDifferentOutput, { frame: 2, value: 8 });
  const streamAdapter = join(installedRoot, "examples", "pcm-stream.mjs");
  const trainingPath = join(scratch, "pcm-stream-training.json");
  const fitPath = join(scratch, "pcm-stream-fit.json");
  const streamOutput = join(scratch, "pcm-stream-output.raw");
  // Rotate the final sample across files to cover both tie directions in packet tails.
  const samples = [128, 384, -128, -384, 255, -255];
  const observed = [0, 2, 0, -2, 1, -1];
  const streams = samples.map((_, offset) => {
    const indices = Array.from({ length: 129 }, (_, i) => (i + offset) % samples.length);
    return { samples: indices.map(i => samples[i]), observed: indices.map(i => observed[i]) };
  });
  await writeFile(trainingPath, JSON.stringify({ schemaVersion: 1, streams }));
  const fitBytes = execFileSync(process.execPath, [streamAdapter, "fit", "24", trainingPath]);
  assert.equal(JSON.parse(fitBytes).status, "identified");
  await writeFile(fitPath, fitBytes);
  const challenge = join(installedRoot, "examples", "pcm-challenge.mjs");
  const challengePlan = JSON.parse(execFileSync(process.execPath, [challenge, "plan", "24", fitPath]));
  assert.equal(challengePlan.probes.length, 8);
  assert.equal(challengePlan.probes.reduce((sum, probe) => sum + probe.samples.length, 0), 244);
  const challengeReceipt = join(scratch, "pcm-challenge-observations.json");
  const challengeAnswers = { schemaVersion: 1, planSha256: challengePlan.planSha256, observations: [] };
  await writeFile(challengeReceipt, JSON.stringify(challengeAnswers));
  const checkChallenge = () => JSON.parse(execFileSync(process.execPath, [challenge, "check", "24", fitPath, challengeReceipt]));
  assert.equal(checkChallenge().status, "incomplete");
  challengeAnswers.observations.push({ id: "max-1", observed: [-32768] });
  await writeFile(challengeReceipt, JSON.stringify(challengeAnswers));
  const contradicted = checkChallenge();
  assert.equal(contradicted.status, "refuted");
  assert.deepEqual(contradicted.firstMismatch, { id: "max-1", frame: 0, input: 8388607, predicted: 32767, observed: -32768 });
  const checkedOutput = join(scratch, "pcm-checked.s16le");
  const deliverChecked = () => spawnSync(process.execPath,
    [challenge, "deliver", "24", fitPath, challengeReceipt, pcmInput, checkedOutput, "2"], { encoding: "utf8" });
  const withheld = deliverChecked();
  assert.equal(withheld.status, 1, withheld.stderr);
  assert.equal(JSON.parse(withheld.stdout).delivery, "withheld");
  await assert.rejects(readFile(checkedOutput), { code: "ENOENT" });
  // Known test converter: signed 24-bit to nearest-even signed 16-bit with saturation.
  const observed24 = x => {
    const value = x / 256;
    const lower = Math.floor(value);
    const rounded = value - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(value);
    return Math.max(-32768, Math.min(32767, rounded));
  };
  challengeAnswers.observations = challengePlan.probes.map(({ id, samples }) => ({ id, observed: samples.map(observed24) }));
  await writeFile(challengeReceipt, JSON.stringify(challengeAnswers));
  const written = deliverChecked();
  assert.equal(written.status, 0, written.stderr);
  assert.equal(JSON.parse(written.stdout).delivery, "written");
  assert.deepEqual(await readFile(checkedOutput), Buffer.from("0000feffff7f", "hex"));
  const priorPath = join(scratch, "pcm-stream-prior.json");
  await writeFile(priorPath, JSON.stringify({ schemaVersion: 1, width: 24, models: [JSON.parse(fitBytes).model] }));
  const newTraining = join(scratch, "pcm-new-target.json");
  await writeFile(newTraining, JSON.stringify({ schemaVersion: 1, streams: [] }));
  const fresh = JSON.parse(execFileSync(process.execPath, [streamAdapter, "fit", "24", newTraining, priorPath]));
  assert.equal(fresh.status, "ambiguous");
  assert.equal(fresh.matchingCount, fresh.candidateCount);
  assert.deepEqual(fresh.selection.preferredModel, JSON.parse(fitBytes).model);
  const selector = join(installedRoot, "examples", "method-selector.mjs");
  const paired = join(scratch, "paired-reviews.json");
  const selectorFile = join(scratch, "selector.json");
  const contextFile = join(scratch, "new-context.json");
  const observations = [false, true].map(sameRoute => ({
    id: String(sameRoute), context: { width32: true, seenRoute: true, sameRoute },
    reset: { qualified: true, calls: 2, frames: 64 },
    inherit: { qualified: true, calls: sameRoute ? 1 : 3, frames: 64 },
  }));
  await writeFile(paired, JSON.stringify({ schemaVersion: 1, rows: observations }));
  await writeFile(selectorFile, execFileSync(process.execPath, [selector, "fit", paired]));
  for (const row of observations) {
    await writeFile(contextFile, JSON.stringify(row.context));
    const choice = JSON.parse(execFileSync(process.execPath, [selector, "select", selectorFile, contextFile]));
    assert.equal(choice.action, row.context.sameRoute ? "inherit" : "reset");
  }
  const historyFile = join(scratch, "review-batches.json");
  const batches = [[0, 50], [3, 0], [4, 0]].map(([reset, inherit], index) => {
    const id = "file-" + index;
    return { id: "batch-" + index, rows: [{
      id, cohortSha256: createHash("sha256").update(id).digest("hex"), context: { matched: true },
      reset: { qualified: true, calls: reset, frames: 0 }, inherit: { qualified: true, calls: inherit, frames: 0 },
    }] };
  });
  await writeFile(historyFile, JSON.stringify({ schemaVersion: 1, features: ["matched"], batches }));
  const adapted = JSON.parse(execFileSync(process.execPath, [selector, "adapt", historyFile]));
  assert.equal(adapted.selected, "recent");
  assert.deepEqual(adapted.validation.map(fold => fold.selectedBeforeReview), ["frozen", "frozen"]);
  assert.equal(adapted.adaptiveTotals.calls, 7);
  assert.equal(adapted.totals.recent.calls, 3);
  await writeFile(selectorFile, JSON.stringify(adapted.model));
  await writeFile(contextFile, JSON.stringify({ matched: true }));
  assert.equal(JSON.parse(execFileSync(process.execPath, [selector, "select", selectorFile, contextFile])).action, "inherit");
  const categorical = batches.map(batch => ({ ...batch, rows: batch.rows.map(row => ({
    ...row, truth: null, reset: { prediction: "same", calls: row.reset.calls, frames: 0 },
    inherit: { prediction: "same", calls: row.inherit.calls, frames: 0 },
  })) }));
  const labeledFile = join(scratch, "categorical-reviews.json");
  await writeFile(labeledFile, JSON.stringify({ schemaVersion: 1, features: ["matched"], batches: categorical }));
  const sparse = JSON.parse(execFileSync(process.execPath, [selector, "adapt-labels", labeledFile]));
  assert.equal(sparse.selected, adapted.selected);
  assert.deepEqual(sparse.adaptiveTotals, { failureBounds: { min: 0, max: 2 }, calls: 7, frames: 0 });
  await writeFile(selectorFile, JSON.stringify(sparse.model));
  assert.equal(JSON.parse(execFileSync(process.execPath, [selector, "select", selectorFile, contextFile])).action, "inherit");
  categorical[2].rows[0].inherit.prediction = "other";
  await writeFile(labeledFile, JSON.stringify({ schemaVersion: 1, features: ["matched"], batches: categorical }));
  const pendingLabels = spawnSync(process.execPath, [selector, "adapt-labels", labeledFile], { encoding: "utf8" });
  assert.equal(pendingLabels.status, 1);
  assert.deepEqual(JSON.parse(pendingLabels.stdout).reviews.required, ["file-2"]);
  assert.ok(fresh.nextProbe.samples.length > 0);
  execFileSync(process.execPath, [streamAdapter, "apply", "24", fitPath, pcmInput, streamOutput, "2"]);
  assert.deepEqual(await readFile(streamOutput), Buffer.from("0000feffff7f", "hex"));
  const { runProbeDemo } = await import(pathToFileURL(join(installedRoot, "examples", "probe-demo.mjs")).href);
  const { runMeasurementDemo } = await import(pathToFileURL(join(installedRoot, "examples", "measurement-demo.mjs")).href);
  const measurement = await runMeasurementDemo(join(installedRoot,"dist","cli.js"),await mkdtemp(join(scratch,"measurement-demo-")));
  assert.deepEqual([measurement.interval,measurement.adjustment,measurement.actualResidual,measurement.delivery,measurement.unknown],
    [[2000,2999],-2499,-249,"passed","review"]);
  assert.deepEqual([measurement.bound,measurement.conflict],["decrease","review"]);
  const probeDemo = await runProbeDemo(join(installedRoot, "dist", "cli.js"), await mkdtemp(join(scratch, "probe-demo-")));
  assert.equal(probeDemo.confirmedLocale, "fr");
  assert.equal(probeDemo.guaranteedBudget, 2);
  assert.equal(probeDemo.checkedCandidates, 4);
  assert.ok(probeDemo.observations.length > 0 && probeDemo.observations.length <= probeDemo.guaranteedBudget);
  assert.equal(probeDemo.audit.status, "supported");
  assert.equal(probeDemo.historyCases, 1);
  assert.equal(probeDemo.replayed, true);
  assert.equal(probeDemo.repair.added, "cy");
  assert.equal(probeDemo.repair.counterexample.probe, "count-11");
  assert.deepEqual(probeDemo.repair.future.map(row => row.identified), ["en","fr","ru","ar","cy"]);
  const { runLearnedRuleDemo } = await import(pathToFileURL(join(installedRoot, "examples", "learned-rule-demo.mjs")).href);
  const ruleDemo = await runLearnedRuleDemo(join(installedRoot, "dist", "cli.js"), await mkdtemp(join(scratch, "rule-demo-")));
  assert.equal(ruleDemo.futureTasks, 80);
  assert.equal(ruleDemo.verifiedProgramOutputs, 240);
  assert.equal(ruleDemo.rule.kind, "threshold");
  assert.deepEqual(ruleDemo.changeFromSeed, { status: "equivalent", witness: null });
  const forecast = rolloutCall(["text-route-predict", fitted.runDirectory, fitted.fitSha256, routeTickets]);
  const scored = rolloutCall(["text-route-score", join(forecast.runDirectory, "predictions.json"), forecast.predictionsSha256, routeLabels]);
  assert.equal(scored.fixed, 1);
  const pendingLabel = join(scratch, "pending-route-review.jsonl");
  await writeFile(pendingLabel, JSON.stringify({ id: "parcel-2", queue: null }));
  const partialRouteScore = rolloutCall(["text-route-score", join(forecast.runDirectory, "predictions.json"), forecast.predictionsSha256,
    pendingLabel, "--review-bounds"]);
  assert.deepEqual(partialRouteScore.reviewBounds, { observedNetCorrect: 0, minNetCorrect: -1, maxNetCorrect: 1,
    direction: "undetermined", unresolvedDisagreementIds: ["parcel-2"] });
  const refit = rolloutCall(["text-route-update", fitted.runDirectory, fitted.fitSha256, forecast.runDirectory,
    forecast.predictionsSha256, routeLabels, createHash("sha256").update(routeTruth).digest("hex")]);
  assert.equal(refit.report.resolved, 4);
  assert.deepEqual(rolloutCall(["improvement-collect-replay", collection.runDirectory, scratch, collection.reportSha256]).report,
    collection.report);
  const stage = rolloutCall(["improvement-stage", "rollout", trial.id, rolloutPolicy]);
  assert.deepEqual(rolloutCall(["improvement-rollout-status", "rollout"], 1).reasons, ["insufficient-shadow-runs"]);
  const sample = rolloutCall(["improvement-shadow", "rollout", stage.rolloutId, "ticket:rollout", pilotInput]);
  rolloutCall(["improvement-feedback", "rollout", sample.run.id, rolloutFeedback]);
  assert.equal(rolloutCall(["improvement-status", "rollout"]).release.id, parent);
  const approvedRollout = rolloutCall(["improvement-promote", "rollout", trial.id]).release;
  assert.equal(approvedRollout.rolloutId, stage.rolloutId);
  assert.match(approvedRollout.qualificationSha256, /^[a-f0-9]{64}$/u);
  assert.equal(rolloutCall(["improvement-rollback", "rollout"]).release.id, parent);
  const installed = runTa(["analyze", fixture]);
  assert.equal(installed.status, 0, installed.error?.message ?? installed.stderr);
  assert.equal(installed.stderr, "");
  const actual = JSON.parse(installed.stdout);
  const checkout = execFileSync(process.execPath, [join(project, "src", "cli.ts"), "analyze", fixture, join(project, "policy.json")], {
    cwd: scratch, encoding: "utf8", timeout: 60_000,
  });
  assert.deepEqual(actual, JSON.parse(checkout));
  assert.equal(actual.provider, "ta-javascript@1");
  assert.equal(actual.edges.length, 1);
  assert.equal(actual.unknowns.length, 0);
  const { evidence } = actual.edges[0];
  assert.equal(evidence.sha256, createHash("sha256").update(source).digest("hex"));
  const citation = Buffer.from(source).subarray(evidence.byteStart, evidence.byteEnd).toString("utf8");
  assert.match(citation, /value/);

  const missing = runTa(["analyze", join(scratch, "absent")]);
  assert.equal(missing.status, 2, missing.stderr);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /absent/);
  const invalid = join(scratch, "partial-fixture");
  await mkdir(invalid);
  await writeFile(join(invalid, "broken.js"), "export const = ;\n");
  const partial = runTa(["analyze", invalid]);
  assert.equal(partial.status, 2, partial.stderr);
  assert.equal(partial.stdout, "");
  assert.match(partial.stderr, /syntax|parse/i);

  const iteration = runTa(["iterate"]);
  assert.equal(iteration.status, 0, iteration.stderr);
  const { runDirectory } = JSON.parse(iteration.stdout);
  assert.equal(dirname(runDirectory), join(await realpath(scratch), "runs"));
  const replay = runTa(["replay", runDirectory]);
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).reproduced, true);

  const release = await verifyRelease(project, scratch, runTa, join(consumer, "node_modules", "transcend-anything"));
  const strategyTrial = runTa(["strategy-trial"]);
  assert.equal(strategyTrial.status, 0, strategyTrial.error?.message ?? strategyTrial.stderr);
  assert.equal(strategyTrial.stderr, "");
  const strategy = JSON.parse(strategyTrial.stdout);
  const [firstRound, secondRound] = strategy.rounds;
  assert.equal(strategy.mode, "fixture");
  assert.equal(strategy.rounds.length, 2);
  assert.notEqual(firstRound.family, secondRound.family);
  assert.equal(secondRound.proposal.parentSha256, firstRound.candidate.sha256);
  assert.equal(strategy.positiveLineage, true);
  assert.deepEqual(JSON.parse(await readFile(join(strategy.runDirectory, "report.json"), "utf8")), strategy);
  const strategyRuntime = await verifyStrategyRuntime(scratch, runTa);
  const improvement = await verifyImprovement(scratch, runTa, join(consumer, "node_modules", "transcend-anything"));
  const productionControls = await verifyProductionControls(scratch, runTa);
  const { verifyProductionPilot } = await import("./verify-production-pilot.mjs");
  const productionPilot = await verifyProductionPilot(scratch, runTa, join(consumer, "node_modules", "transcend-anything"));

  const preflightPacket = join(consumer, "node_modules", "transcend-anything", "fixtures", "preflight", "routing.json");
  const preflightSha256 = createHash("sha256").update(await readFile(preflightPacket)).digest("hex");
  const checkedPreflight = runTa(["improvement-preflight", preflightPacket, preflightSha256]);
  assert.equal(checkedPreflight.status, 0, checkedPreflight.stderr);
  const preflight = JSON.parse(checkedPreflight.stdout);
  assert.equal(preflight.status, "ready");
  assert.equal(preflight.sameVersion.disagreements, 0);
  assert.equal(preflight.abstention.every(({ passed }) => passed), true);
  const recordedCapture = runTa(["artifact-capture", "analyze-javascript-application", fixture]);
  assert.equal(recordedCapture.status, 0, recordedCapture.stderr);
  const capture = JSON.parse(recordedCapture.stdout);
  await rm(fixture, { recursive: true });
  const restoredCapture = runTa(["artifact-replay", capture.runDirectory]);
  assert.equal(restoredCapture.status, 0, restoredCapture.stderr);
  assert.deepEqual(JSON.parse(restoredCapture.stdout).capture, capture.capture);
  const module = join(scratch, "interface.wasm");
  const kernelImage = moduleElf(Buffer.from("license=Dual MIT/GPL\0alias=first\0alias=second\0"));
  const kernelPath = join(scratch, "example.ko.gz");
  await writeFile(kernelPath, gzipSync(kernelImage.bytes));
  const kernelCall = runTa(["artifact-capture", "inspect-linux-module", kernelPath]);
  assert.equal(kernelCall.status, 0, kernelCall.stderr);
  const kernelCapture = JSON.parse(kernelCall.stdout);
  await rm(kernelPath);
  const kernelReplay = runTa(["artifact-replay", kernelCapture.runDirectory]);
  assert.equal(kernelReplay.status, 0, kernelReplay.stderr);
  assert.deepEqual(JSON.parse(kernelReplay.stdout), kernelCapture);
  const kernelEvidence = JSON.parse(await readFile(join(kernelCapture.runDirectory, "evidence.json"), "utf8"));
  assert.equal(kernelEvidence.observation.status, "observed");
  assert.deepEqual(kernelEvidence.observation.moduleImage, { compression: "gzip", bytes: kernelImage.bytes.length,
    sha256: createHash("sha256").update(kernelImage.bytes).digest("hex") });
  assert.deepEqual(kernelEvidence.observation.entries.map(({ key, value }) => [key, value]),
    [["license", "Dual MIT/GPL"], ["alias", "first"], ["alias", "second"]]);
  const moduleBytes = Buffer.from("0061736d01000000010401600000020701016d0166000007050101670000", "hex");
  await writeFile(module, moduleBytes);
  const wasmCapture = runTa(["artifact-capture", "inspect-wasm-interface", module]);
  assert.equal(wasmCapture.status, 0, wasmCapture.stderr);
  const wasm = JSON.parse(wasmCapture.stdout);
  const { observation } = JSON.parse(await readFile(join(wasm.runDirectory, "evidence.json"), "utf8"));
  assert.equal(observation.status, "observed");
  assert.deepEqual(observation.imports, [{ module: "m", name: "f", kind: "function", index: 0, typeIndex: 0, byteOffset: 17, sizeBytes: 6 }]);
  assert.deepEqual(observation.exports, [{ name: "g", kind: "function", index: 0, byteOffset: 26, sizeBytes: 4 }]);
  const protocolVersion = "2026-07-28";
  const _meta = { "io.modelcontextprotocol/protocolVersion": protocolVersion, "io.modelcontextprotocol/clientCapabilities": {} };
  const mcpInput = [
    { id: 1, method: "server/discover", params: { _meta } },
    { id: 2, method: "tools/call", params: { _meta, name: "artifact_capture",
      arguments: { capability: "inspect-wasm-interface", path: "interface.wasm", inlineEvidenceLimit: 16384 } } },
  ].map((request) => JSON.stringify({ jsonrpc: "2.0", ...request })).join("\n") + "\n";
  const mcp = runTa(["--workspace", scratch, "mcp"], { input: mcpInput });
  assert.equal(mcp.status, 0, mcp.stderr);
  const [discovery, mcpCapture] = mcp.stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(discovery.id, 1);
  assert.ok(discovery.result.supportedVersions.includes(protocolVersion));
  assert.equal(mcpCapture.id, 2);
  assert.deepEqual(mcpCapture.result.structuredContent.capture, wasm.capture);
  const { captureId: inlineCaptureId, inlineEvidence } = mcpCapture.result.structuredContent;
  const inlineBytes = await readFile(join(scratch, "runs", inlineCaptureId, "evidence.json"));
  assert.deepEqual(inlineEvidence, { evidenceSha256: wasm.capture.evidenceSha256,
    sizeBytes: inlineBytes.length, text: inlineBytes.toString("utf8") });
  assert.equal(createHash("sha256").update(inlineBytes).digest("hex"), wasm.capture.evidenceSha256);
  await rm(module);
  const wasmReplay = runTa(["artifact-replay", wasm.runDirectory]);
  assert.equal(wasmReplay.status, 0, wasmReplay.stderr);
  assert.deepEqual(JSON.parse(wasmReplay.stdout), wasm);
  const modelFile = join(scratch, "header-only.safetensors");
  const modelJson = Buffer.from('{"matrix":{"dtype":"F32","shape":[16384,1024],"data_offsets":[0,67108864]}}');
  const modelPrefix = Buffer.alloc(8);
  modelPrefix.writeBigUInt64LE(BigInt(modelJson.length));
  const modelHeader = Buffer.concat([modelPrefix, modelJson]);
  const modelBytes = modelHeader.length + 67_108_864;
  await writeFile(modelFile, modelHeader);
  await truncate(modelFile, modelBytes);
  const modelCapture = runTa(["artifact-capture", "inspect-model-artifact", modelFile]);
  assert.equal(modelCapture.status, 0, modelCapture.stderr);
  const savedModel = JSON.parse(modelCapture.stdout);
  assert.equal(savedModel.capture.schemaVersion, 2);
  assert.equal(savedModel.capture.artifact.bytes, modelBytes);
  assert.equal(savedModel.capture.artifact.headerBytes, modelHeader.length);
  assert.deepEqual(await readFile(join(savedModel.runDirectory, "header.bin")), modelHeader);
  const movedModel = join(scratch, "moved-model-capture");
  await rename(savedModel.runDirectory, movedModel);
  await rm(modelFile);
  const modelReplay = runTa(["artifact-replay", movedModel]);
  assert.equal(modelReplay.status, 0, modelReplay.stderr);
  assert.deepEqual(JSON.parse(modelReplay.stdout).capture, savedModel.capture);
  const installedFixtures = join(consumer, "node_modules", "transcend-anything", "fixtures");
  const forward = runTa(["improvement-learning", join(installedFixtures, "improvement-learning", "forward-routing.json")]);
  assert.equal(forward.status, 0, forward.stderr);
  const forwardReport = JSON.parse(forward.stdout);
  const { rounds, comparisons } = forwardReport.continuation;
  assert.deepEqual(rounds, ["july"]);
  assert.equal(comparisons.frozen.evaluationDelta, -1);
  assert.equal(comparisons.fixed.evaluationDelta, 0);
  assert.equal(comparisons.frozen.pairedCases.bothPassed, 2);
  const catalogAudit = runTa(["improvement-learning-audit", forwardReport.runDirectory, forwardReport.packetSha256]);
  assert.equal(catalogAudit.status, 0, catalogAudit.stderr);
  assert.deepEqual(JSON.parse(catalogAudit.stdout).holdout.rounds, { lower: 2, upper: 2, total: 2 });
  const runnerManifest = join(installedFixtures, "workflow-notices", "manifest.json");
  const notice = runTa(["workflow-notices", runnerManifest, "a4275fce64e860c4a52bfea47e8f9b26eb74c68f61282530b4cc13b5a34effe8", "2025-04-07T09:00:00Z"]);
  assert.equal(notice.status, 0, notice.stderr);
  const compiledNotice = JSON.parse(notice.stdout);
  const noticeReplay = runTa(["workflow-notices-replay", compiledNotice.runDirectory, compiledNotice.receiptSha256]);
  assert.equal(noticeReplay.status, 0, noticeReplay.stderr);
  assert.equal(JSON.parse(noticeReplay.stdout).artifactSha256, compiledNotice.artifactSha256);
  const runnerCandidate = JSON.parse(await readFile(join(compiledNotice.runDirectory, "artifact.json"), "utf8"));
  assert.deepEqual(runnerCandidate.rules.find((rule) => rule.when.topic === "linux-x64").then, { queue: "reserve" });
  const u16Source = join(scratch, "shift.u16");
  await writeFile(u16Source, "fn map(x: u16) -> u16 { x << (x & 31) }\n");
  const u16 = runTa(["u16-compile", u16Source]);
  assert.equal(u16.status, 0, u16.stderr);
  assert.match(u16.stdout, /ta-u16@1/);
  assert.match(u16.stdout, /uint16_t map_u16\(uint16_t input\)/);
  const library = join(installedFixtures, "u16");
  const oracle = join(scratch, "saturating-increment.u16le");
  await writeFile(oracle, execFileSync(process.execPath, [join(library, "saturating-increment-reference.mjs")]));
  const qualified = runTa(["u16-trial", join(library, "saturating-increment-baseline.u16"), join(library, "saturating-increment.u16"), oracle]);
  assert.equal(qualified.status, 0, qualified.stderr);
  const proof = JSON.parse(qualified.stdout);
  assert.deepEqual(proof.report.baseline.firstMismatch, { input: 65535, expected: 255, actual: 0 });
  assert.equal(proof.report.status, "repaired");
  const compiled = runTa(["u16-compile", "--target", "linux-kernel", join(library, "saturating-increment.u16")]);
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.equal(compiled.stdout, await readFile(join(proof.runDirectory, "candidate.kernel.c"), "utf8"));
  const replayedU16 = runTa(["u16-trial-replay", proof.runDirectory]);
  assert.equal(replayedU16.status, 0, replayedU16.stderr);
  assert.deepEqual(JSON.parse(replayedU16.stdout).report, proof.report);
  const int8Trial = runTa(["int8-linear-trial", join(installedFixtures, "int8-linear", "two-channels.json"), "--optimize-for", "macs"]);
  assert.equal(int8Trial.status, 0, int8Trial.stderr);
  const int8 = JSON.parse(int8Trial.stdout);
  assert.deepEqual(int8.report.selection, { objective: "macs", kernel: "sparse" });
  assert.equal(int8.report.verification.outputsChecked, 4);
  const int8Replay = runTa(["int8-linear-replay", int8.runDirectory, int8.receiptSha256]);
  assert.equal(int8Replay.status, 0, int8Replay.stderr);
  assert.deepEqual(JSON.parse(int8Replay.stdout), int8);
  const shared = rolloutCall(["int8-linear-trial", join(installedFixtures, "int8-linear", "shared-weights.json")]);
  const specialized = rolloutCall(["int8-linear-synthesize", shared.runDirectory, shared.receiptSha256]);
  assert.equal(specialized.report.plan.sharedReuses, 1);
  assert.equal(specialized.report.nativeCheck.outputs, 22);
  const reconstructed = rolloutCall(["int8-linear-synthesis-replay", specialized.runDirectory, specialized.receiptSha256, shared.runDirectory]);
  assert.deepEqual(reconstructed, specialized);
  const network = rolloutCall(["int8-network-compile", join(installedFixtures, "int8-linear", "rounding-network.json")]);
  assert.deepEqual(network.report.network.layers.map(l => l.rounding), ["single-rounding", "double-rounding"]);
  assert.equal(network.report.network.verification.outputsChecked, 2);
  assert.equal(network.report.assessments[0].defaultMode, null);
  assert.deepEqual(rolloutCall(["int8-network-replay", network.runDirectory, network.receiptSha256]), network);
  const roundingFixture = JSON.parse(await readFile(join(installedFixtures, "int8-linear", "rounding-network.json"), "utf8"));
  const probeNetwork = join(scratch, "probe-network.json"), probeRequest = join(scratch, "probe-request.json");
  const probeTask = join(scratch, "probe-task.json");
  await Promise.all([
    writeFile(probeNetwork, JSON.stringify({schemaVersion:1,rounding:"infer",layout:"direct",layers:[roundingFixture.layers[0]],
      inputs:[[1]],expected:[[0]]})),
    writeFile(probeRequest, JSON.stringify({schemaVersion:1,family:"fixed-point-rounding",probes:[{id:"one",cost:1,input:[1]}]})),
    writeFile(probeTask, JSON.stringify({schemaVersion:1,caseId:"installed-rounding",strategy:"guaranteed",budget:1})),
  ]);
  const exported = rolloutCall(["int8-network-probes", probeNetwork, probeRequest]);
  const catalogPath = join(exported.runDirectory, "catalog.json");
  const exportedBytes = await readFile(catalogPath);
  assert.equal(createHash("sha256").update(exportedBytes).digest("hex"), exported.catalogSha256);
  assert.deepEqual(JSON.parse(exportedBytes).probes, [{id:"one",cost:1,outcomes:["[0]","[1]"]}]);
  assert.deepEqual(rolloutCall(["int8-network-probes-replay", exported.runDirectory, exported.receiptSha256]), exported);
  const installedPlan = rolloutCall(["probe-plan", catalogPath, probeTask]);
  assert.equal(installedPlan.report.next.probe, "one");
  assert.equal(installedPlan.report.guarantee.worstCost, 1);
  const invalidPacket = JSON.parse(await readFile(join(installedFixtures, "int8-linear", "two-channels.json"), "utf8"));
  invalidPacket.expected[0][0]++;
  const counterexample = join(scratch, "int8-counterexample.json");
  await writeFile(counterexample, JSON.stringify(invalidPacket));
  const invalidTrial = rolloutCall(["int8-linear-trial", counterexample], 1);
  const noTimings = rolloutCall(["int8-linear-measure", invalidTrial.runDirectory, invalidTrial.receiptSha256, "/unused/compiler"], 1);
  const checkedFailure = rolloutCall(["int8-linear-measure-audit", noTimings.runDirectory, noTimings.receiptSha256, invalidTrial.runDirectory]);
  assert.equal(checkedFailure.status, "verified");
  assert.equal(checkedFailure.measuredStatus, "failed");
  assert.equal(checkedFailure.timingEvidence, "none");
  const builtWeb = runTa(["rebuild-web", join(installedFixtures, "web-rebuild", "study.json")]);
  assert.equal(builtWeb.status, 0, builtWeb.stderr);
  const web = JSON.parse(builtWeb.stdout);
  assert.equal(web.build.status, "ready");
  const checkedWeb = runTa(["rebuild-web-check", web.runDirectory, join(installedFixtures, "web-rebuild", "check.json")]);
  assert.equal(checkedWeb.status, 0, checkedWeb.stderr);
  const [trace] = JSON.parse(checkedWeb.stdout).cases;
  assert.equal(trace.outcome, "matched");
  assert.equal(trace.reusedStudySequence, false);
  const logic = runTa(["logic-trial", join(installedFixtures, "logic", "full-adder.json")]);
  assert.equal(logic.status, 0, logic.stderr);
  const checkedLogic = JSON.parse(logic.stdout);
  assert.equal(checkedLogic.assignments, 8);
  assert.deepEqual(checkedLogic.outputs.map(({ candidate }) => candidate.matchedAssignments), [8, 8]);
  const rtlExport = runTa(["logic-export-rtl", join(installedFixtures, "logic", "full-adder.json")]);
  assert.equal(rtlExport.status, 0, rtlExport.stderr);
  const rtl = JSON.parse(rtlExport.stdout);
  const rtlBytes = await readFile(join(rtl.runDirectory, "candidate.sv"));
  assert.equal(createHash("sha256").update(rtlBytes).digest("hex"), rtl.build.hdlSha256);
  const rtlReplay = runTa(["logic-rtl-replay", rtl.runDirectory]);
  assert.equal(rtlReplay.status, 0, rtlReplay.stderr);
  assert.deepEqual(JSON.parse(rtlReplay.stdout), rtl);
  const clockedExport = runTa(["rtl-state-trial", join(installedFixtures, "logic", "sequence-detector.json")]);
  assert.equal(clockedExport.status, 0, clockedExport.stderr);
  const clocked = JSON.parse(clockedExport.stdout);
  assert.equal(clocked.build.baseline.reachableStates, 4);
  assert.equal(clocked.build.candidate.reachableStates, 2);
  assert.equal(clocked.build.proof.checkedResetTransitions, 4);
  const clockedReplay = runTa(["rtl-state-replay", clocked.runDirectory]);
  assert.equal(clockedReplay.status, 0, clockedReplay.stderr);
  assert.deepEqual(JSON.parse(clockedReplay.stdout), clocked);
  const reasoningTrial = runTa(["reasoning-campaign", join(installedFixtures, "reasoning", "campaign.json")]);
  assert.equal(reasoningTrial.status, 1, reasoningTrial.stderr);
  const parsedReasoning = JSON.parse(reasoningTrial.stdout);
  assert.equal(parsedReasoning.report.summary.outcome, "not-demonstrated");
  assert.equal(parsedReasoning.report.rounds.length, 3);
  assert.ok(parsedReasoning.report.summary.families.every(({ equalCoverage }) => equalCoverage));
  const reasoningReplay = runTa(["reasoning-campaign-replay", parsedReasoning.runDirectory]);
  assert.equal(reasoningReplay.status, 1, reasoningReplay.stderr);
  assert.deepEqual(JSON.parse(reasoningReplay.stdout), parsedReasoning);
  const payoffPacket = join(scratch, "reasoning-payoff.json");
  const reasoningExample = JSON.parse(await readFile(join(installedFixtures, "reasoning", "campaign.json"), "utf8"));
  await writeFile(payoffPacket, JSON.stringify({ ...reasoningExample, schemaVersion: 2, adoptionHorizon: 16 }));
  const payoffTrial = runTa(["reasoning-campaign", payoffPacket]);
  assert.equal(payoffTrial.status, 1, payoffTrial.stderr);
  const payoff = JSON.parse(payoffTrial.stdout);
  assert.equal(payoff.report.method, "payoff-reasoning-policy@2");
  assert.ok(payoff.report.summary.families.every(({ equalCoverage }) => equalCoverage));
  assert.deepEqual(payoff.report.rounds[0].families[0].arms.fixed.decisions.map(({ selected }) => selected), ["structural-dpll"]);
  await rm(payoffPacket);
  const payoffReplay = runTa(["reasoning-campaign-replay", payoff.runDirectory]);
  assert.equal(payoffReplay.status, 1, payoffReplay.stderr);
  assert.deepEqual(JSON.parse(payoffReplay.stdout), payoff);
  const frozenPacket = join(scratch, "reasoning-frozen.json");
  await writeFile(frozenPacket, JSON.stringify({ ...reasoningExample, schemaVersion: 3, adoptionHorizon: 16 }));
  const frozenTrial = runTa(["reasoning-campaign", frozenPacket]);
  assert.equal(frozenTrial.status, 1, frozenTrial.stderr);
  const frozen = JSON.parse(frozenTrial.stdout);
  assert.equal(frozen.report.frozenAfterRound, reasoningExample.rounds[0].id);
  for (const family of frozen.report.summary.families) {
    assert.ok(family.equalCoverage);
    assert.ok(family.witnesses.some(({ control }) => control === "frozen"));
    assert.equal(family.arms.frozen.verified, family.expected);
  }
  await rm(frozenPacket);
  const frozenReplay = runTa(["reasoning-campaign-replay", frozen.runDirectory]);
  assert.equal(frozenReplay.status, 1, frozenReplay.stderr);
  assert.deepEqual(JSON.parse(frozenReplay.stdout), frozen);
  const sourceMap = join(scratch, "module.js.map");
  await writeFile(sourceMap, JSON.stringify({ version: 3, sources: ["module.ts"], names: [],
    mappings: "AAAA;AACA", sourcesContent: ["const notReturned = true;"] }));
  const mapCapture = runTa(["artifact-capture", "inspect-source-map", sourceMap]);
  assert.equal(mapCapture.status, 0, mapCapture.stderr);
  const evidenceText = await readFile(join(JSON.parse(mapCapture.stdout).runDirectory, "evidence.json"), "utf8");
  assert.equal(evidenceText.includes("notReturned"), false);
  const mapEvidence = JSON.parse(evidenceText).observation;
  assert.equal(mapEvidence.status, "observed");
  assert.deepEqual(mapEvidence.mappings.map(({ generatedLine, originalLine }) => [generatedLine, originalLine]), [[0, 0], [1, 1]]);
  const database = join(scratch, "metadata.sqlite");
  const sqlite = new DatabaseSync(database);
  try {
    sqlite.exec("CREATE TABLE pages(id INTEGER PRIMARY KEY, slug TEXT); CREATE INDEX page_by_slug ON pages(slug);");
  } finally {
    sqlite.close();
  }
  const recordedDatabase = runTa(["artifact-capture", "inspect-sqlite-metadata", database]);
  assert.equal(recordedDatabase.status, 0, recordedDatabase.stderr);
  const schemaEvidence = JSON.parse(await readFile(join(JSON.parse(recordedDatabase.stdout).runDirectory, "evidence.json"), "utf8"));
  assert.equal(schemaEvidence.observation.status, "observed");
  assert.deepEqual(schemaEvidence.observation.schemaObjects.map(({ type, name }) => [type, name]),
    [["table", "pages"], ["index", "page_by_slug"]]);
  const linkFixture = elfWithFunctionReferences();
  const nativeInput = join(scratch, "relocations.o");
  await writeFile(nativeInput, linkFixture.bytes);
  const nativeCapture = runTa(["artifact-capture", "inspect-elf-symbols", nativeInput]);
  assert.equal(nativeCapture.status, 0, nativeCapture.stderr);
  const savedNative = JSON.parse(nativeCapture.stdout);
  await rm(nativeInput);
  const xrefs = runTa(["native-xrefs", savedNative.runDirectory, "to", "symbol:2:2"]);
  assert.equal(xrefs.status, 0, xrefs.stderr);
  const named = JSON.parse(xrefs.stdout);
  assert.equal(named.evidenceId, savedNative.capture.evidenceId);
  assert.deepEqual(named.references.map(r => [r.from, r.kind, r.evidence.name, r.evidence.addend]),
    [["file:" + linkFixture.relocationOffset, "elf-relocation", "helper", "-4"]]);
  const fieldTask = join(scratch, "field-task.json");
  const fieldTarget = createHash("sha256").update("installed-field-fixture").digest("hex");
  await writeFile(fieldTask, JSON.stringify({ schemaVersion: 1, targetSha256: fieldTarget, inputs: ["left","right"], outputs:["active"],
    budget: 3, observations: [{input:"00",output:"1"}, {input:"10",output:"0"}, {input:"01",output:"1"}] }));
  const planned = runTa(["field-map-plan", fieldTask]);
  assert.equal(planned.status, 0, planned.stderr);
  const fieldPlan = JSON.parse(planned.stdout);
  assert.deepEqual(fieldPlan.report.outputs[0].rule, {input:"left",inverted:true});
  const fieldChecks = join(scratch,"field-checks.json");
  await writeFile(fieldChecks, JSON.stringify({schemaVersion:1,targetSha256:fieldTarget,observations:[{input:"11",output:"0"}]}));
  const checkedFields = runTa(["field-map-audit", fieldPlan.runDirectory, fieldPlan.receiptSha256, fieldChecks]);
  assert.equal(checkedFields.status, 0, checkedFields.stderr);
  const fieldAudit = JSON.parse(checkedFields.stdout);
  assert.equal(fieldAudit.report.status, "confirmed-on-checks");
  const fieldReplay = runTa(["field-map-replay", fieldAudit.runDirectory, fieldAudit.receiptSha256]);
  assert.equal(fieldReplay.status, 0, fieldReplay.stderr);
  assert.deepEqual(JSON.parse(fieldReplay.stdout).report, fieldAudit.report);
  const fieldManifest = join(scratch,"field-audits.json");
  await writeFile(fieldManifest,JSON.stringify({schemaVersion:1,audits:[
    {directory:fieldAudit.runDirectory,receiptSha256:fieldAudit.receiptSha256}]}));
  const derived = runTa(["field-map-catalog",fieldManifest]);
  assert.equal(derived.status,0,derived.stderr);
  const derivedCatalog = JSON.parse(derived.stdout);
  assert.equal(derivedCatalog.report.modelCount,1);
  await rm(fieldAudit.runDirectory,{recursive:true});
  const derivedReplay = runTa(["field-map-catalog-replay",derivedCatalog.runDirectory,derivedCatalog.receiptSha256]);
  assert.equal(derivedReplay.status,0,derivedReplay.stderr);
  assert.deepEqual(JSON.parse(derivedReplay.stdout).report,derivedCatalog.report);
  const bytes = await readFile(packagePath);
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version,
    artifactSha256: createHash("sha256").update(bytes).digest("hex"), installProfile: "offline, no runtime npm dependencies",
    provider: actual.provider, citation,
    checks: ["source CLI parity", "missing input", "partial extraction", "installed iterate/replay", "offline JavaScript capture replay",
      "offline Wasm interface capture replay", "offline sparse model header capture replay", "installed MCP discovery and capture parity", "installed web build and held-out path",
      "installed logic trial", "installed RTL export and replay", "installed clocked RTL trial and replay",
      "installed int8 linear kernel selection and replay", "installed weight-specific C11 synthesis and portable verification driver",
      "installed mixed-rounding network calibration, C11 generation and replay", "installed review archive backup, restore and correction",
      "installed offline native measurement audit", "installed bounds for partially reviewed route predictions",
      "installed reasoning campaign and replay", "installed reasoning payoff and replay", "installed frozen-history control and replay", "installed source map observation",
      "installed SQLite metadata", "installed compressed Linux module declarations and replay", "installed continuing and frozen search on fresh routing cases",
      "installed retrospective catalog bounds", "installed dated JSONL notice compilation and replay", "installed review selection and trial handoff",
      "installed required-field proposals from reviewed records", "installed paired method comparison with bound observations",
      "installed context routing with text fallback and refit", "installed delayed routing reviews across frozen batches",
      "installed threshold learning, blind selection and verified feedback",
      "installed plural-rule identification, independent policy cost check, audit and learning replay",
      "installed integer network probe export and guaranteed plan",
      "installed checked sessions, refuted catalog repair and five fresh Intl formatter checks",
      "installed PCM catalog planning and signed PCM delivery",
      "installed repeated PCM probe and first differing frame",
      "installed contextual PCM calibration and packet-aware file delivery",
      "installed PCM full-scale challenge and first contradiction",
      "installed checked PCM delivery writes only after complete agreement",
      "installed prior-guided PCM probe on an unobserved target",
      "installed method selector fitted from paired outcomes",
      "installed chronological history selection and next-task prediction",
      "installed categorical review requests, bounded losses and next-task prediction",
      "installed directional native reference lookup after removing the input", "installed field mapping inference, audit and replay",
      "installed catalog derived from audited maps and replay after removing the parent",
      "installed measured timestamp correction, verified update, masked source and relocated review",
      "installed intake-bound decision, conflicting source and replay without manifest",
      "no runtime npm dependencies"], release,
    strategyFixture: { rounds: strategy.rounds.length, positiveLineage: strategy.positiveLineage, mode: strategy.mode },
    strategyRuntime,
    improvement,
    collectionProposal,
    recordLinkage,
    feedbackWindow,
    reviewQuery,
    queryBackup,
    requiredFields,
    methodComparison,
    contextRoute,
    learnedRule: { tasks: ruleDemo.futureTasks, rule: ruleDemo.rule, totalComparisons: ruleDemo.totalComparisons },
    probePolicy: { checkedCandidates: probeDemo.checkedCandidates, worstCost: probeDemo.guaranteedBudget,
      confirmedLocale: probeDemo.confirmedLocale, audit: probeDemo.audit.status, replayed: probeDemo.replayed, repair:probeDemo.repair },
    productionControls,
    productionProfile: { version, rejectedProtectedSeed: true, strictRunRejected: true, health: JSON.parse(health.stdout),
      rollout: { stage: stage.rolloutId, qualificationSha256: approvedRollout.qualificationSha256, rolledBack: true } },
    productionPilot,
    preflight,
  }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
