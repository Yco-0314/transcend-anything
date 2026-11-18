import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { prepareBenchmark, scoreBenchmark } from "../src/benchmark.ts";
import { subprocessProjector } from "../src/code-projectors.ts";
import { checkPromotion } from "../src/promotion.ts";
import { readReleaseRuntime, releaseRuntimeDigest } from "../src/release-runtime.ts";
import { iterateCode } from "../src/trial.ts";

const project = fileURLToPath(new URL("../", import.meta.url));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

test("benchmark gives both arms the same observation and scores portable evidence", async (t) => {
  const repository = await mkdtemp(join(tmpdir(), "ta-benchmark-test-"));
  t.after(() => rm(repository, { recursive: true, force: true }));
  for (const path of ["src", "package.json"]) {
    await cp(join(project, path), join(repository, path), { recursive: true });
  }
  await symlink(join(project, "node_modules"), join(repository, "node_modules"), "junction");
  const root = join(repository, "benchmarks", "javascript");
  const fixture = join(root, "one");
  const trial = join(repository, "trial");
  await Promise.all([mkdir(fixture, { recursive: true }), mkdir(trial)]);
  const source = 'export const load = (name) => [import("./view.js"), import(name)];\n';
  const expected = [
    {kind: "dynamic-import", specifier: "./view.js", snippet: 'import("./view.js")'},
    {kind: "unknown", specifier: null, snippet: "import(name)"},
  ].map(({kind, specifier, snippet}) => ({
    kind, file: "entry.js", specifier, imported: null, exported: null,
    byteStart: source.indexOf(snippet), byteEnd: source.indexOf(snippet) + snippet.length,
  }));
  const projector = `
    export function projectObservations(input) {
      const edges = [], unknowns = [];
      for (const link of input.links) {
        const {kind, file, specifier, imported, exported, evidence} = link;
        if (specifier === null) unknowns.push({file, reason:"dynamic-import-target", evidence});
        else edges.push({kind, file, specifier, imported, exported, evidence});
      }
      return {edges, unknowns};
    }
  `;
  await Promise.all([
    writeFile(join(root, "cases.json"), JSON.stringify([{ id: "one", directory: "one", expected }])),
    writeFile(join(fixture, "entry.js"), source),
    writeFile(join(fixture, "view.js"), "export const view = true;\n"),
    writeFile(join(trial, "candidate.json"), '{"namedReexports":true}'),
    writeFile(join(trial, "baseline-projector.ts"), projector),
    writeFile(join(trial, "candidate-projector.ts"), projector),
    writeFile(join(trial, "report.json"), JSON.stringify({
      status: "eligible",
      candidatePolicySha256: sha256(JSON.stringify({namedReexports:true}, null, 2) + "\n"),
      code: {
      baselineCommit: "1".repeat(40), candidateCommit: "2".repeat(40),
      baselineSourceSha256: sha256(projector), candidateSourceSha256: sha256(projector),
    }})),
  ]);

  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args], {
    cwd: repository, encoding: "utf8", timeout: 20_000,
  });
  const prepared = cli("benchmark", "prepare", trial);
  assert.equal(prepared.status, 0, prepared.stderr);
  const { runDirectory, extraction, schemaVersion, tasks } = JSON.parse(prepared.stdout);
  assert.equal(schemaVersion, 2);
  assert.equal(extraction.calls, 1);
  assert.deepEqual(tasks[0].inputs, {
    raw: join(runDirectory, "inputs", "one", "raw.json"),
    projected: join(runDirectory, "inputs", "one", "projected.json"),
  });

  const rawPath = join(runDirectory, "inputs", "one", "raw.json");
  const rawPacket = await readFile(rawPath, "utf8");
  const projectedPacket = await readFile(tasks[0].inputs.projected, "utf8");
  const facts = JSON.parse(rawPacket).facts;
  assert.equal(facts.provider, "ta-javascript@1");
  assert.equal(facts.sourceEvidenceId, JSON.parse(projectedPacket).sourceEvidenceId);
  assert.equal(rawPacket, await readFile(join(runDirectory, "evidence", `${facts.sourceEvidenceId}.json`), "utf8"));
  const response = JSON.stringify({ claims: expected.map(({byteStart, byteEnd, ...fact}) => ({
    ...fact, evidence: { sha256: sha256(source), byteStart, byteEnd },
  })) });
  await Promise.all([
    writeFile(join(runDirectory, "answers", "one", "raw.json"), response),
    writeFile(join(runDirectory, "answers", "one", "projected.json"), response),
  ]);
  const scored = cli("benchmark", "score", runDirectory);
  assert.equal(scored.status, 0, scored.stderr);
  const result = JSON.parse(scored.stdout);
  assert.equal(result.schemaVersion, 2);
  assert.deepEqual(result.results.map(({ arm }: { arm: string }) => arm), ["raw", "projected"]);
  assert.equal(result.arms.raw.passed, 1);
  assert.equal(result.arms.projected.verified, 2);
  assert.equal(result.arms.raw.inputBytes, Buffer.byteLength(rawPacket));
  assert.equal(result.arms.projected.inputBytes, Buffer.byteLength(projectedPacket));
  const legacy = join(repository, "legacy-benchmark");
  await cp(runDirectory, legacy, { recursive: true });
  const legacyProtocol = join(legacy, "protocol.json");
  const historical = JSON.parse(await readFile(legacyProtocol, "utf8"));
  delete historical.schemaVersion;
  const { raw, projected } = historical.pairs[0].inputs;
  historical.pairs[0].inputs = { rea: raw, ta: projected };
  await writeFile(legacyProtocol, JSON.stringify(historical));
  for (const directory of ["inputs", "answers"]) {
    await rename(join(legacy, directory, "one", "raw.json"), join(legacy, directory, "one", "rea.json"));
    await rename(join(legacy, directory, "one", "projected.json"), join(legacy, directory, "one", "ta.json"));
  }
  const legacyScore = cli("benchmark", "score", legacy);
  assert.equal(legacyScore.status, 0, legacyScore.stderr);
  const legacyResult = JSON.parse(legacyScore.stdout);
  assert.equal(legacyResult.schemaVersion, undefined);
  assert.deepEqual(legacyResult.arms, { rea: result.arms.raw, ta: result.arms.projected });
  assert.deepEqual(legacyResult.results, result.results.map((entry: { arm: string }) => ({
    ...entry, arm: entry.arm === "raw" ? "rea" : "ta",
  })));

  await writeFile(join(runDirectory, "answers", "one", "projected.json"), "unparseable");
  const malformed = cli("benchmark", "score", runDirectory);
  assert.equal(malformed.status, 0, malformed.stderr);
  const failedResult = JSON.parse(malformed.stdout);
  assert.equal(failedResult.arms.projected.passed, 0);
  assert.equal(failedResult.arms.raw.passed, 1);
  assert.equal(failedResult.results.find((entry: {arm: string}) => entry.arm === "projected").answerValid, false);
  assert.match(failedResult.results.find((entry: {arm: string}) => entry.arm === "projected").score.errors.join(" "), /not valid JSON/i);

  await writeFile(rawPath, rawPacket + " ");
  const changed = cli("benchmark", "score", runDirectory);
  assert.equal(changed.status, 2, changed.stderr);
  assert.match(changed.stderr, /benchmark input.*changed/i);
});

test("managed benchmark scores pinned TA projections from one retained observation against trusted expectations", async (t) => {
  const repository = await mkdtemp(join(tmpdir(), "ta-incumbent-benchmark-"));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const suite = join(repository, "benchmarks", "javascript");
  const fixture = join(suite, "example");
  const trialFixture = join(repository, "fixtures", "trial");
  const projector = join(repository, "src", "project-observations.ts");
  await Promise.all([mkdir(fixture, { recursive: true }), mkdir(trialFixture, { recursive: true }),
    mkdir(join(repository, "src"))]);
  const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  const policy = { namedReexports: true };
  const policySha256 = sha256(json(policy));
  const source = 'export const render = () => import("./view.js");\n';
  const fact = { kind: "dynamic-import", specifier: "./view.js", file: "entry.js", imported: null, exported: null };
  const byteStart = source.indexOf("import(");
  const byteEnd = source.indexOf(");") + 1;
  const cases = [{ id: "example", directory: "example", expected: [{ ...fact, byteStart, byteEnd }] }];
  const trialSource = 'export const readReport = () => import("./reports.js");\n';
  const trialCases = [{ id: "trial", directory: "trial", suite: "development", expected: [
    { ...fact, specifier: "./reports.js", source: 'import("./reports.js")' },
  ] }];
  const baseline = 'export function projectObservations() { return {edges: [], unknowns: []}; }\n';
  const checkoutSource = "// Original checkout projector\n" + baseline;
  const candidate = 'export function projectObservations(facts) { return {edges: facts.links, unknowns: []}; }\n';
  const policyPath = join(repository, "policy.json");
  await Promise.all([
    writeFile(join(suite, "cases.json"), json(cases)),
    writeFile(join(fixture, "entry.js"), source),
    writeFile(join(fixture, "view.js"), "export const view = true;\n"),
    writeFile(join(repository, "fixtures", "cases.json"), json(trialCases)),
    writeFile(join(repository, "fixtures", "code-cases.json"), json([])),
    writeFile(join(trialFixture, "entry.js"), trialSource),
    writeFile(join(trialFixture, "reports.js"), "export const report = true;\n"),
    writeFile(policyPath, json(policy)),
  ]);

  const git = (args: string[], input?: string) => execFileSync("git", args, {
    cwd: repository, encoding: "utf8", input,
  }).trim();
  git(["init", "--quiet"]);
  git(["config", "user.name", "TA benchmark test"]);
  git(["config", "user.email", "ta-test@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  const commit = async (source: string, message: string) => {
    await writeFile(projector, source);
    git(["add", "src/project-observations.ts"]);
    git(["commit", "--quiet", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };
  const checkoutCommit = await commit(checkoutSource, "Initial projection");
  const baselineCommit = await commit(baseline, "Incumbent projection");
  const candidateCommit = await commit(candidate, "Candidate projection");
  const trial = await iterateCode(repository, baselineCommit, candidateCommit, policyPath);
  assert.equal(trial.status, "eligible");
  const { code } = trial;
  const checkout = { version: 1, policy, policySha256, projector: checkoutSource, projectorSha256: sha256(checkoutSource),
    provenance: { kind: "checkout" }, previous: null };
  const previousId = git(["hash-object", "-w", "--stdin"], json(checkout));
  const legacyRelease = {
    ...checkout, projector: baseline, projectorSha256: code.baselineSourceSha256,
    provenance: { kind: "promotion", decisionDirectory: trial.runDirectory, code: {
      baselineCommit: checkoutCommit, candidateCommit: baselineCommit,
      baselineSourceSha256: checkout.projectorSha256, candidateSourceSha256: code.baselineSourceSha256,
    } },
    previous: { releaseId: previousId, snapshot: checkout },
  };
  const legacyId = git(["hash-object", "-w", "--stdin"], json(legacyRelease));
  git(["update-ref", "refs/ta/active", legacyId]);
  await assert.rejects(prepareBenchmark(repository, trial.runDirectory), /requalify the active TA release/i);
  const runtime = await readReleaseRuntime();
  const receipt = json({ status: "ready", code: legacyRelease.provenance.code, policySha256 });
  await writeFile(join(trial.runDirectory, "decision.json"), receipt);
  const releaseId = git(["hash-object", "-w", "--stdin"], json({
    ...legacyRelease, version: 2, runtime, runtimeSha256: releaseRuntimeDigest(runtime),
    provenance: { ...legacyRelease.provenance, decisionSha256: sha256(receipt) },
  }));
  git(["update-ref", "refs/ta/active", releaseId]);

  const prepared = await prepareBenchmark(repository, trial.runDirectory);
  assert.equal(prepared.extraction.calls, 1);
  assert.ok(prepared.incumbent);
  assert.equal(prepared.incumbent.releaseId, releaseId);
  const { runDirectory } = prepared;
  const response = json({ claims: [{ ...fact, evidence: { sha256: sha256(source), byteStart, byteEnd } }] });
  await Promise.all(Object.keys(prepared.tasks[0].inputs).map((arm) =>
    writeFile(join(runDirectory, "answers", "example", `${arm}.json`), response)));
  const verification = { project: repository, incumbent: prepared.incumbent, code,
    projectors: { baseline: subprocessProjector(baseline), candidate: subprocessProjector(candidate) } };
  const scored = await scoreBenchmark(runDirectory, false, verification);
  assert.equal(scored.arms.raw.verified, 1);
  assert.equal(scored.arms.projected.verified, 1);
  assert.equal(scored.incumbent?.results[0].incumbent.verified, 0);
  assert.equal(scored.incumbent?.results[0].candidate.verified, 1);
  assert.ok(scored.incumbent?.results[0].sourceEvidenceId.startsWith("ev_"));
  const ready = await checkPromotion(repository, trial.runDirectory, [runDirectory]);
  assert.equal(ready.status, "ready", ready.reasons.join("\n"));
  assert.ok("activeRelease" in ready);
  assert.equal(ready.activeRelease?.releaseId, releaseId);
  assert.equal(ready.incumbentComparison?.exactEvidenceGain, 1);
  assert.equal(ready.incumbentComparison?.byteGrowth[0]?.id, "example");
  assert.equal(git(["rev-parse", "refs/ta/active"]), releaseId);
  await assert.rejects(scoreBenchmark(runDirectory, false, {
    ...verification, incumbent: { ...verification.incumbent, releaseId: previousId },
  }), /current active TA release/i);

  const modifiedCases = json([{ ...cases[0], expected: [{ ...cases[0].expected[0], byteStart: byteStart + 1 }] }]);
  const protocolPath = join(runDirectory, "protocol.json");
  const originalProtocol = JSON.parse(await readFile(protocolPath, "utf8"));
  await writeFile(protocolPath, json({ ...originalProtocol, provider: "ta@6.9.0" }));
  await assert.rejects(scoreBenchmark(runDirectory, false, verification), /versioned observation provider/i);
  await writeFile(protocolPath, json({ ...originalProtocol, provider: "rea-agents@6.8.0" }));
  await assert.rejects(scoreBenchmark(runDirectory, false, verification), /archived observation provider/i);
  await Promise.all([
    writeFile(join(runDirectory, "corpus", "cases.json"), modifiedCases),
    writeFile(protocolPath, json({ ...originalProtocol, casesSha256: sha256(modifiedCases) })),
  ]);
  await assert.rejects(scoreBenchmark(runDirectory, false, verification), /trusted suite/i);

  const spoofedPacket = await readFile(join(runDirectory, "inputs", "example", "projected.json"), "utf8");
  originalProtocol.pairs[0].incumbentInput = { sha256: sha256(spoofedPacket), bytes: Buffer.byteLength(spoofedPacket) };
  await Promise.all([
    writeFile(join(runDirectory, "corpus", "cases.json"), json(cases)),
    writeFile(protocolPath, json(originalProtocol)),
    writeFile(join(runDirectory, "inputs", "example", "incumbent.json"), spoofedPacket),
  ]);
  await assert.rejects(scoreBenchmark(runDirectory, false, verification), /packets do not replay/i);
});
