import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function verifyImprovement(scratch, ta, installed) {
  const workspace = join(scratch, "improvement workspace");
  const restored = join(scratch, "restored improvement workspace");
  for (const path of [workspace, restored]) {
    await mkdir(path);
    execFileSync("git", ["init", "--quiet", path]);
  }
  function command(args, expected = 0, directory = workspace) {
    const result = ta(["--workspace", directory, ...args]);
    assert.equal(result.status, expected, result.stderr || result.error?.message || result.stdout);
    return expected === 2 ? result.stderr : JSON.parse(result.stdout);
  }
  async function json(name, value) {
    const path = join(scratch, name + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  }

  const catalog = command(["artifact-capabilities"]);
  assert.equal(catalog.provider, "ta-artifacts@1");
  assert.ok(catalog.capabilities.some(({ id }) => id === "inspect-native-sections"));
  const native = join(scratch, "owned ELF sample");
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  elf.writeUInt16LE(2, 16);
  elf.writeUInt16LE(62, 18);
  elf.writeUInt32LE(1, 20);
  elf.writeUInt16LE(64, 52);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(64, 58);
  await writeFile(native, elf);
  assert.ok(catalog.capabilities.some(({ id }) => id === "inspect-elf-symbols"));
  assert.ok(catalog.capabilities.some(({ id }) => id === "inspect-elf-unwind-ranges"));
  const nativeResult = command(["artifact-capture", "inspect-elf-notes", native]);
  const symbolResult = command(["artifact-capture", "inspect-elf-symbols", native]);
  const unwindResult = command(["artifact-capture", "inspect-elf-unwind-ranges", native]);
  assert.deepEqual(command(["artifact-replay", symbolResult.runDirectory]).capture, symbolResult.capture);
  assert.deepEqual(command(["artifact-replay", unwindResult.runDirectory]).capture, unwindResult.capture);
  await rm(native);
  const portable = join(scratch, "portable Evidence");
  await cp(nativeResult.runDirectory, portable, { recursive: true, errorOnExist: true, force: false });
  assert.deepEqual(command(["artifact-replay", portable], 0, restored).capture, nativeResult.capture);

  const contractArtifact = { entrypoint: "run",
    source: "export const run = (input) => ({operation:input.evidence.capability, id:input.capture.evidenceId});" };
  const evidenceSpec = await json("evidence spec", { domain: "coding", artifact: contractArtifact, cases: [
    { id: "preserve-evidence-id", input: { capture: { evidenceId: "evidence-1" }, evidence: { capability: "example" } },
      expected: { operation: "example", id: "evidence-1" }, protected: true },
  ] });
  command(["improvement-init", "native-evidence", evidenceSpec]);
  const evidenceReceipt = command(["improvement-run-evidence", "native-evidence", portable]);
  assert.equal(evidenceReceipt.baseline.status, "returned", evidenceReceipt.baseline.error);
  assert.deepEqual(evidenceReceipt.baseline.output, { operation: "inspect-elf-notes", id: nativeResult.capture.evidenceId });
  await writeFile(join(portable, "evidence.json"), "\n", { flag: "a" });
  assert.match(command(["artifact-replay", portable], 2, restored), /digest/i);

  const { createAnalyzer } = await import(pathToFileURL(join(installed, "dist", "analyze.js")).href);
  const analyzer = createAnalyzer();
  async function sourceFixture(name, content) {
    const directory = join(scratch, name);
    await mkdir(directory);
    await Promise.all([writeFile(join(directory, "entry.js"), content),
      writeFile(join(directory, "local.js"), "export const item = 1;\n")]);
    return directory;
  }
  const [anchorDir, devLocal, heldLocalDir, devPackage, heldPackageDir] = await Promise.all([
    sourceFixture("project anchor", 'export { item } from "./local.js"; export const lazy = (name) => import(name);'),
    sourceFixture("project development local", 'export const lazy = () => import("./local.js");'),
    sourceFixture("project holdout local", '\n// independent sample\nexport async function start() { return import("./local.js"); }'),
    sourceFixture("project development package", 'export const lazy = () => import("example-dependency");'),
    sourceFixture("project holdout package", '\n// separate package\nexport const run = () => import("@example/plugin");'),
  ]);
  const [anchor, heldLocal, heldPackage] = await Promise.all([anchorDir, heldLocalDir, heldPackageDir].map(async (directory) =>
    ({ facts: await analyzer.observe(directory), policy: { namedReexports: true } })));
  function expectOutput({ facts }) {
    const edges = facts.links.filter(({ specifier }) => specifier !== null);
    const unknowns = facts.links.filter(({ specifier }) => specifier === null)
      .map(({ file, evidence }) => ({ file, evidence, reason: "dynamic-import-target" }));
    return { provider: facts.provider, sourceEvidenceId: facts.sourceEvidenceId, edges, unknowns };
  }
  for (const [input, expected] of [[heldLocal, "./local.js"], [heldPackage, "@example/plugin"]]) {
    assert.equal(input.facts.links.length, 1);
    assert.equal(input.facts.links[0].kind, "dynamic-import");
    assert.equal(input.facts.links[0].specifier, expected);
  }
  assert.ok(anchor.facts.links.some(({ kind }) => kind === "named-reexport"));
  assert.ok(anchor.facts.links.some(({ specifier }) => specifier === null));

  const source = await readFile(new URL("../src/project-observations.ts", import.meta.url), "utf8");
  const projector = stripTypeScriptTypes(source).replace(/^import type[^\n]*\n/u, "");
  const original = projector + "\nexport function run({ facts, policy }) { return projectObservations(facts, policy); }";
  const needle = '      if (specifier === null) {';
  assert.ok(original.includes(needle));
  const revised = (condition) => original.replace(needle,
    `      if (${condition}) edges.push({ kind, file, specifier, imported, exported, evidence });\n${needle}`);
  const coding = (source) => ({ entrypoint: "run", source });
  const codingSpec = await json("projector spec", { domain: "coding", artifact: coding(original), cases: [
    { id: "preserve-static-and-unknown", input: anchor, expected: expectOutput(anchor), protected: true },
    { id: "relative-dynamic-import", input: heldLocal, expected: expectOutput(heldLocal) },
    { id: "package-dynamic-import", input: heldPackage, expected: expectOutput(heldPackage) },
  ] });
  const projectorSeed = command(["improvement-init", "projector", codingSpec]).release;
  async function advance(object, parent, data, expectedOutput, candidate, gain, shadow = false) {
    const useRea = typeof data === "string";
    const input = useRea ? data : await json(object + " input " + gain, data);
    const run = command([useRea ? "improvement-analyze" : "improvement-run", object, input]);
    const expected = useRea ? expectedOutput(run.input) : expectedOutput;
    if (useRea) {
      assert.equal(run.provenance.evidenceId, run.input.facts.sourceEvidenceId);
      assert.match(run.provenance.artifactSha256, /^[a-f0-9]{64}$/u);
      assert.ok(expected.edges.length > 0);
    }
    assert.equal(run.baseline.status, "returned", run.baseline.error);
    assert.notDeepEqual(run.baseline.output, expected);
    const source = await json(object + " corrected " + gain,
      { baseline: { accepted: false, protectedPass: true }, source: "controlled verification", expected });
    command(["improvement-feedback", object, run.id, source]);
    const proposal = await json(object + " pool " + gain, { parent: parent.id, budget: 1, candidates: [candidate] });
    const trial = command(["improvement-propose", object, proposal]);
    assert.deepEqual(trial.developmentRuns, [run.id]);
    assert.deepEqual(trial.decision.gained, [gain]);
    assert.deepEqual(trial.decision.lost, []);
    if (shadow) {
      assert.match(command(["improvement-promote", object, trial.id], 2), /mature matched feedback/i);
      const independent = await json(object + " independent shadow " + gain, { ...data, priority: "low" });
      const pair = command(["improvement-run", object, independent, trial.id]);
      assert.deepEqual(pair.candidate.output, expected);
      const label = await json(object + " paired " + gain, { baseline: { accepted: false, protectedPass: true },
        candidate: { accepted: true, protectedPass: true }, source: "controlled matched verification" });
      command(["improvement-feedback", object, pair.id, label]);
    }
    const release = command(["improvement-promote", object, trial.id]).release;
    assert.equal(release.parent, parent.id);
    return { release, trialId: trial.id, feedbackRunId: run.id, gain, input };
  }
  const first = await advance("projector", projectorSeed, devLocal, expectOutput,
    coding(revised('specifier?.startsWith(".")')), "relative-dynamic-import");
  const second = await advance("projector", first.release, devPackage, expectOutput,
    coding(revised("specifier !== null")), "package-dynamic-import");
  const activeProjector = command(["improvement-analyze", "projector", second.input]);
  assert.deepEqual(activeProjector.baseline.output, expectOutput(activeProjector.input));

  const urgent = { when: { priority: "urgent" }, then: { queue: "urgent" } };
  const ask = { when: { topic: "order" }, then: { followUp: "What is your order ID?" } };
  const route = { when: { topic: "order", hasOrderId: true }, then: { queue: "orders" } };
  const workflow = (...rules) => ({ defaultQueue: "general", rules: [urgent, ...rules] });
  const routingSpec = await json("routing spec", { domain: "workflow", artifact: workflow(), gate: { minPairs: 1, minAgeMs: 0 }, cases: [
    { id: "urgent-anchor", input: { priority: "urgent", topic: "order" }, expected: urgent.then, protected: true },
    { id: "prompt-for-order", input: { topic: "order", requestedQueue: "other" }, expected: ask.then },
    { id: "known-order", input: { topic: "order", orderId: "holdout", requestedQueue: "other" }, expected: route.then },
  ] });
  const workflowSeed = command(["improvement-init", "routing", routingSpec]).release;
  const workflowOne = await advance("routing", workflowSeed, { topic: "order" }, ask.then, workflow(ask), "prompt-for-order", true);
  const workflowTwo = await advance("routing", workflowOne.release, { topic: "order", orderId: "development" },
    route.then, workflow(route, ask), "known-order", true);

  const check = (directory) => command(["improvement-run", "routing", workflowTwo.input], 0, directory);
  const atS2 = check(workspace);
  const bundlePath = join(scratch, "routing.bundle");
  const portableLedger = command(["improvement-export", "routing", bundlePath]);
  const imported = command(["improvement-import", "routing", bundlePath, portableLedger.sha256], 0, restored);
  assert.equal(imported.release.id, workflowTwo.release.id);
  const replay = command(["improvement-replay", "routing", atS2.id], 0, restored);
  assert.equal(replay.reproduced, true);
  command(["improvement-rollback", "routing"], 0, restored);
  const atS1 = check(restored);
  command(["improvement-restore", "routing", workflowTwo.release.id], 0, restored);
  const restoredS2 = check(restored);
  const routing = [atS2, atS1, restoredS2].map(({ baseline }) => baseline.output);
  assert.deepEqual(routing, [route.then, ask.then, route.then]);

  const packet = join(installed, "fixtures", "improvement-learning", "campaign.json");
  const campaign = command(["improvement-learning", packet]);
  const counts = (report) => Object.fromEntries(Object.entries(report.arms).map(([name, arm]) =>
    [name, { acceptedRounds: arm.heldOut.acceptedRounds, totalEvaluations: arm.heldOut.totalEvaluations }]));
  const heldOut = counts(campaign);
  assert.deepEqual(heldOut.learning, { acceptedRounds: 2, totalEvaluations: 4 });
  assert.deepEqual(heldOut.reset, { acceptedRounds: 2, totalEvaluations: 6 });
  const strongPacket = await json("strong comparison", { ...JSON.parse(await readFile(packet, "utf8")),
    fixedAction: "route-by-request" });
  const strong = command(["improvement-learning", strongPacket]);
  const strongHeldOut = counts(strong);
  assert.deepEqual(strongHeldOut.learning, strongHeldOut.fixed);
  const qualityPacket = join(installed, "fixtures", "improvement-learning", "data-quality-campaign.json");
  const quality = command(["improvement-learning", qualityPacket]);
  const qualityHeldOut = counts(quality);
  assert.deepEqual(qualityHeldOut, { fixed: strongHeldOut.fixed, reset: heldOut.reset, learning: heldOut.learning });
  const protectedChecks = quality.arms.learning.rounds.filter(({ phase }) => phase === "holdout")
    .flatMap(({ evaluation }) => evaluation.checks.filter(({ protected: guard }) => guard));
  assert.equal(protectedChecks.length, 4);
  assert.ok(protectedChecks.every(({ passed }) => passed));
  const summarize = ({ release, trialId, feedbackRunId, gain }) =>
    ({ releaseId: release.id, parent: release.parent, trialId, feedbackRunId, gain });
  return { mode: "installed-controlled-verification", catalogSize: catalog.capabilities.length,
    nativeEvidence: { id: nativeResult.capture.evidenceId, restoredAndVerified: true, consumedByImprovement: true },
    coding: { seed: projectorSeed.id, generations: [first, second].map(summarize),
      frozenEvidenceInputs: analyzer.metrics.calls, activeEntry: "improvement-analyze", activeEvidenceId: activeProjector.provenance.evidenceId },
    workflow: { seed: workflowSeed.id, generations: [workflowOne, workflowTwo].map(summarize), routingAfterSwitch: routing },
    crossCheckout: { importedRelease: imported.release.id, replayedRun: atS2.id, reproduced: replay.reproduced,
      bundleSha256: portableLedger.sha256 },
    learning: { mode: "controlled-offline-search", comparisons: campaign.comparisons, heldOut, strongHeldOut,
      dataQuality: { heldOut: qualityHeldOut, protectedChecks: protectedChecks.length, comparisons: quality.comparisons } },
  };
}
