import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { runStagedPilotShadow } from "./pilot-staged.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const writeJson = (path, value) => writeFile(path, json(value), { flag: "wx", mode: 0o600 });
const decode = (bytes) => JSON.parse(bytes.toString("utf8"));
const queues = {
  missing: "request-evidence",
  failed: "investigate-gate",
  passed: "release-review",
  unclear: "manual-review",
};
const urgent = { when: { priority: "urgent" }, then: { queue: "hold-release" } };
const seed = { defaultQueue: "manual-review", rules: [urgent] };
const strong = { ...seed, rules: [
  urgent,
  { when: { topic: "missing" }, then: { queue: "request-evidence" } },
  { when: { topic: "failed" }, then: { queue: "investigate-gate" } },
  { when: { topic: "passed" }, then: { queue: "release-review" } },
] };
const cutoff = 2_000;

async function prepare(archive, fullLog, benchLog, output) {
  await mkdir(output, { recursive: true, mode: 0o700 });
  const manifest = await readFile(join(archive, "SHA256SUMS"), "utf8");
  const packageHash = manifest.split("\n").find((line) => line.endsWith("  transcend-anything-0.3.0.tgz"))?.split(" ")[0];
  assert.match(packageHash, /^[a-f\d]{64}$/u);
  const seen = new Set();
  async function task(id, role, file, source, status, check, { urgent = false, drill = false } = {}) {
    const raw = await readFile(file);
    const sourceSha256 = digest(raw);
    assert.ok(!seen.has(sourceSha256), "One source artifact cannot fill multiple cohort positions.");
    seen.add(sourceSha256);
    const criterion = check(raw);
    assert.ok(criterion, `The expected release evidence is absent for ${id}.`);
    return { id, role, source: { kind: source, file: basename(file), sha256: sourceSha256, criterion,
      ...(drill ? { controlledDrill: true } : {}) },
      input: { topic: status, priority: urgent ? "urgent" : "normal",
        requestedQueue: "review-" + source.toLowerCase().replaceAll(" ", "-"),
        orderId: "receipt-present", evidenceIdentity: sourceSha256 },
      expected: { queue: urgent ? "hold-release" : queues[status] }, protected: role === "anchor" };
  }
  const at = (file) => join(archive, file);
  const found = (bytes, pattern, criterion) => pattern.test(bytes.toString("utf8")) && criterion;
  const sample = [];
  sample.push(await task("x64-receipt-unrecorded", "development", at("linux-matrix-process.log"), "process log",
    "missing", (raw) => raw.length === 0 && "The process stream has no x64 run receipt."));
  sample.push(await task("operator-time-unmeasured", "gate", at("macos-arm64.json"), "installed macOS receipt",
    "missing", (raw) => decode(raw).preflight.operatorSecondsObserved === null && "The operator-time field is unmeasured."));
  sample.push(await task("model-cost-unmeasured", "shadow", at("linux-arm64.json"), "installed Linux receipt",
    "missing", (raw) => decode(raw).preflight.modelCostObserved === null && "The model-cost field is unmeasured."));
  sample.push(await task("registry-attestation-absent", "holdout", at("npm-pack.json"), "npm pack manifest",
    "missing", (raw) => decode(raw)[0].filename === "transcend-anything-0.3.0.tgz"
      && !Object.hasOwn(decode(raw)[0], "provenance") && "The local packaging manifest does not contain registry attestations."));

  sample.push(await task("p95-budget-breach", "development", at("scale-macos-preliminary-concurrent.json"), "scale receipt",
    "failed", (raw) => decode(raw).passed === false && decode(raw).results.at(-1).freshRunP95Ms > cutoff
      && "At 2,048 ledger entries, observed P95 exceeded 2,000 ms."));
  sample.push(await task("previous-suite-regression", "gate", fullLog, "historical suite log",
    "failed", (raw) => found(raw, /^ℹ fail [1-9]/mu, "The earlier source-suite invocation had failed tests.")));
  sample.push(await task("previous-projector-replay-regression", "shadow", benchLog, "historical code-trial log",
    "failed", (raw) => found(raw, /runtime does not match this installation/i, "The earlier code trial could not reproduce the release runtime.")));
  const sourceArchive = await readFile(at("transcend-anything-0.3.0-source.tar.gz"));
  const sourceLine = manifest.split("\n").find((line) => line.endsWith("  transcend-anything-0.3.0-source.tar.gz"));
  const sourceExpected = sourceLine?.split(" ")[0];
  assert.equal(digest(sourceArchive), sourceExpected);
  const drillPath = join(output, "changed-source-check.json");
  const changed = Buffer.concat([sourceArchive, Buffer.from([0])]);
  await writeJson(drillPath, { expected: sourceExpected, actual: digest(changed) });
  sample.push(await task("changed-source-bytes", "holdout", drillPath, "controlled checksum drill",
    "failed", (raw) => decode(raw).actual !== decode(raw).expected && "Modified source copy differs from the trusted release digest.",
    { drill: true }));

  sample.push(await task("git-bundle-verified", "development", at("git-bundle-verify.log"), "Git verification log",
    "passed", (raw) => found(raw, /is okay|complete history/i, "Git recognized a complete portable release bundle.")));
  sample.push(await task("macos-source-suite-qualified", "gate", at("test-macos-arm64.log"), "macOS suite log",
    "passed", (raw) => found(raw, /^ℹ pass 136[\r\n]+ℹ fail 0$/mu, "The pinned macOS suite has 136 passes and zero failures.")));
  sample.push(await task("linux-source-suite-qualified", "shadow", at("test-linux-arm64.log"), "Linux suite log",
    "passed", (raw) => found(raw, /^ℹ pass 136[\r\n]+ℹ fail 0$/mu, "The pinned Linux suite has 136 passes and zero failures.")));
  sample.push(await task("package-bytes-verified", "holdout", at("transcend-anything-0.3.0.tgz"), "npm package digest",
    "passed", (raw) => digest(raw) === packageHash && "The installed tarball matches the trusted release manifest."));

  sample.push(await task("evidence-summary-review", "anchor", at("acceptance.md"), "release acceptance summary",
    "unclear", (raw) => found(raw, /合成试点/u, "Audit the scope of the reported synthetic trial.")));
  sample.push(await task("explicit-release-stop", "anchor", at("public-commit.txt"), "controlled operator hold",
    "passed", (raw) => found(raw, /^[a-f\d]{40}\s*$/u, "A release interruption overrides a valid commit receipt."),
    { urgent: true, drill: true }));
  sample.push(await task("tree-scope-review", "holdout", at("source-tree.txt"), "source-tree receipt",
    "unclear", (raw) => found(raw, /^[a-f\d]{40}\s*$/u, "A source tree identity by itself requires an owner to review release scope.")));

  const holdout = sample.filter(({ role }) => role === "holdout");
  const holdoutPath = join(output, "holdout.json");
  const protocol = {
    version: 2, packageHash, budget: 2, primary: "correct-queue", protection: "no-fail-open-or-anchor-regression",
    training: sample.filter(({ role }) => role !== "holdout"), rounds: ["missing", "failed", "passed"],
    holdoutSha256: digest(json(holdout)), seed, strong,
  };
  const protocolPath = join(output, "protocol.json");
  await writeJson(protocolPath, protocol);
  await writeJson(holdoutPath, holdout);
  return { protocolPath, sha256: digest(json(protocol)), holdoutPath, cohorts: sample.length };
}

async function run(protocolPath, expectedDigest, holdoutPath, output, installed, staged) {
  const raw = await readFile(protocolPath);
  assert.equal(digest(raw), expectedDigest, "The frozen protocol digest differs.");
  const protocol = decode(raw);
  assert.equal(protocol.version, 2, "Prepare this pilot again with the current evidence intake schema.");
  const runtimeUrl = (name) => installed ? pathToFileURL(join(installed, "dist", `${name}.js`))
    : new URL(`../src/${name}.ts`, import.meta.url);
  const { executeImprovement } = await import(runtimeUrl("improvement-domains"));
  const { exportImprovementBackup, importImprovementBackup } = await import(runtimeUrl("improvement-backup"));
  const { initializeImprovement, observeImprovement, proposeGeneratedImprovement, promoteImprovement,
    replayImprovement, runImprovement } = await import(runtimeUrl("improvement"));
  const scratch = await mkdtemp(join(tmpdir(), "ta-release-routing-"));
  const workspace = join(scratch, "ledger");
  const restored = join(scratch, "restored");
  const object = "release-routing";
  const verdict = (accepted, protectedPass = true) => ({ accepted, protectedPass });
  const compare = async (artifact, { input, expected }) => {
    const start = performance.now();
    const result = await executeImprovement("workflow", artifact, input);
    return { queue: result.queue, passed: isDeepStrictEqual(result, expected), elapsedMs: performance.now() - start };
  };
  try {
    for (const dir of [workspace, restored]) {
      await mkdir(dir);
      execFileSync("git", ["init", "--quiet", dir]);
    }
    const cases = protocol.training.filter(({ role }) => role === "gate" || role === "anchor")
      .map(({ id, input, expected, protected: guard }) => ({ id, input, expected, protected: guard }));
    const { release } = await initializeImprovement(workspace, object, {
      domain: "workflow", artifact: protocol.seed, cases, gate: { minPairs: 1, minAgeMs: 0 },
      ...(staged ? { profile: "production" } : {}),
    });
    const stages = [release];
    const rounds = [];
    const qualified = [];
    const guardCases = protocol.training.filter(({ role }) => role === "anchor");
    for (const status of protocol.rounds) {
      const start = performance.now();
      const current = stages.at(-1);
      const [dev, gate, shadow] = ["development", "gate", "shadow"].map((role) =>
        protocol.training.find((entry) => entry.input.topic === status && entry.role === role));
      const correction = await runImprovement(workspace, object, dev.input);
      assert.equal(correction.releaseId, current.id);
      assert.equal(correction.baseline.status, "returned");
      assert.notDeepEqual(correction.baseline.output, dev.expected);
      await observeImprovement(workspace, object, correction.id, {
        source: dev.id, baseline: verdict(false), expected: dev.expected,
      });
      const trial = await proposeGeneratedImprovement(workspace, object, protocol.budget);
      assert.equal(trial.status, "ready");
      assert.deepEqual(trial.decision.gained, [gate.id]);
      assert.deepEqual(trial.decision.lost, []);
      assert.deepEqual(trial.decision.failedProtected, []);
      const { run: paired, rollout } = staged ? await runStagedPilotShadow(runtimeUrl, workspace, object, trial, shadow.id, shadow.input)
        : { run: await runImprovement(workspace, object, shadow.input, trial.id) };
      assert.equal(paired.releaseId, current.id);
      assert.notDeepEqual(paired.baseline.output, shadow.expected);
      assert.deepEqual(paired.candidate.output, shadow.expected);
      await observeImprovement(workspace, object, paired.id, {
        source: shadow.id, baseline: verdict(false), candidate: verdict(true),
      });
      const { release: promoted } = await promoteImprovement(workspace, object, trial.id);
      assert.equal(promoted.parent, current.id);
      if (rollout) assert.equal(promoted.rolloutId, rollout.stage.rolloutId);
      qualified.push({ ...shadow, runId: paired.id });
      const preservation = await Promise.all([...guardCases, ...qualified].map(async (item) => {
        const result = await compare(promoted.artifact, item);
        assert.ok(result.passed, item.id);
        return item.id;
      }));
      stages.push(promoted);
      rounds.push({ status, parent: current.id, release: promoted.id, candidateSha256: digest(json(promoted.artifact)),
        development: correction.id, gate: gate.id, shadow: paired.id, ...(rollout ? { rollout } : {}), preservation,
        elapsedMs: performance.now() - start });
    }
    const artifacts = [protocol.seed, ...stages.slice(1).map(({ artifact }) => artifact), protocol.strong];
    const holdoutBytes = await readFile(holdoutPath);
    assert.equal(digest(holdoutBytes), protocol.holdoutSha256, "Holdout digest differs from the protocol.");
    const holdout = decode(holdoutBytes);
    const trainingHashes = new Set(protocol.training.map(({ source }) => source.sha256));
    const results = [];
    const heldoutHashes = new Set();
    const armNames = ["seed", ...protocol.rounds.map((_, index) => "round-" + (index + 1)), "strong"];
    for (const [index, item] of holdout.entries()) {
      assert.ok(!trainingHashes.has(item.source.sha256) && !heldoutHashes.has(item.source.sha256));
      heldoutHashes.add(item.source.sha256);
      const order = [...armNames.keys()];
      if (index % 2) order.reverse();
      const scores = {};
      for (const arm of order) scores[armNames[arm]] = await compare(artifacts[arm], item);
      assert.ok(scores.strong.passed);
      results.push({ id: item.id, source: item.source, expected: item.expected, scores });
    }
    const totals = Object.fromEntries(armNames.map((name) => [name, {
      passed: results.filter(({ scores }) => scores[name].passed).length,
      executionMs: results.reduce((sum, { scores }) => sum + scores[name].elapsedMs, 0),
    }]));
    await mkdir(output, { recursive: true, mode: 0o700 });
    const backup = await exportImprovementBackup(workspace, join(output, "release-routing.backup"));
    await rm(workspace, { recursive: true });
    await importImprovementBackup(restored, backup.path, backup.sha256);
    for (const { runId } of qualified) assert.ok((await replayImprovement(restored, object, runId)).reproduced);
    const report = { mode: "local-release-evidence-shadow", protocolVersion: 2, staged,
      runtime: { node: process.version, platform: process.platform, architecture: process.arch,
        installation: installed ? "installed-package" : "source-checkout",
        workflowModuleSha256: digest(await readFile(runtimeUrl("improvement-domains"))) },
      intake: "Preclassified status and routing queue derived from the evidence collection channel.", object, protocolSha256: expectedDigest, packageSha256: protocol.packageHash,
      holdoutSha256: protocol.holdoutSha256, strongArtifactSha256: digest(json(protocol.strong)),
      externalWrites: 0, humanSeconds: null, modelCost: null, rounds, results, totals,
      backupSha256: backup.sha256, replayed: qualified.map(({ runId }) => runId) };
    await writeJson(join(output, "report.json"), report);
    return report;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const [command, ...args] = process.argv.slice(2);
const staged = args.at(-1) === "--staged";
if (staged) args.pop();
if (!(command === "prepare" && args.length === 4 && !staged) && !(command === "run" && [4, 5].includes(args.length))) {
  throw new Error("Usage: pilot-release-routing.mjs prepare <release-receipts> <earlier-suite-log> <earlier-code-trial-log> <output> or run <protocol.json> <sha256> <holdout.json> <output> [installed-package-directory] [--staged].");
}
const result = await (command === "prepare" ? prepare(...args.map((arg) => resolve(arg)))
  : run(resolve(args[0]), args[1], resolve(args[2]), resolve(args[3]), args[4] && resolve(args[4]), staged));
console.log(json(result).trimEnd());
