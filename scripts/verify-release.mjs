import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const json = (value) => JSON.stringify(value, null, 2) + "\n";
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

async function fixtureAnswers({ runDirectory: directory, tasks }) {
  const corpus = join(directory, "corpus");
  for (const task of await readJson(join(corpus, "cases.json"))) {
    const claims = await Promise.all(task.expected.map(async ({ byteStart, byteEnd, ...claim }) => {
      const bytes = await readFile(join(corpus, task.directory, claim.file));
      return { ...claim, evidence: { byteStart, byteEnd, sha256: createHash("sha256").update(bytes).digest("hex") } };
    }));
    const answers = join(directory, "answers", task.id);
    await mkdir(answers, { recursive: true });
    const { inputs } = tasks.find(({ id }) => id === task.id);
    await Promise.all(Object.keys(inputs).map((arm) => writeFile(join(answers, `${arm}.json`), json({ claims }))));
  }
}

async function verifyArchivedTrial(trial, scratch, ta, installedPackage) {
  const archive = join(scratch, "relocated trial archive");
  await cp(trial.runDirectory, archive, { recursive: true });
  const replayArgs = ["replay", "--archived-evidence", archive];
  const result = ta(replayArgs);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.equal(result.stderr, "");
  const replay = JSON.parse(result.stdout);
  assert.equal(replay.reproduced, true);
  assert.equal(replay.evidenceSource, "archive");
  assert.equal(replay.extraction.calls, 0);
  assert.deepEqual(replay.baseline, trial.baseline);
  assert.deepEqual(replay.candidate, trial.candidate);

  const evidence = join(archive, "evidence");
  const evidenceFiles = (await readdir(evidence)).filter((path) => path.endsWith(".json")).sort();
  assert.ok(evidenceFiles.length > 0);
  await appendFile(join(evidence, evidenceFiles[0]), "\n");
  const changed = ta(replayArgs);
  assert.equal(changed.status, 2, changed.stderr);
  assert.equal(changed.stdout, "");
  assert.match(changed.stderr, /evidence.*(?:changed|hash|digest|differ|match)|(?:hash|digest|changed).*evidence/i);
  return { relocated: true, externalObserverRequired: false, reproduced: replay.reproduced, extractionCalls: 0, tamperRejected: true };
}

/** Rehearse release behaviour with known-answer fixtures through the installed CLI. */
export async function verifyRelease(project, scratch, ta, installedPackage) {
  const workspace = join(scratch, "source workspace");
  const src = join(workspace, "src");
  await mkdir(src, { recursive: true });
  await Promise.all(["fixtures", "benchmarks"].map((name) =>
    cp(join(project, name), join(workspace, name), { recursive: true }),
  ));
  await writeFile(join(workspace, "policy.json"), json({ namedReexports: true }));

  function git(...args) {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
      "-c", "user.name=TA release fixture", "-c", "user.email=ta-fixture@example.invalid", ...args], {
      cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
    }).trim();
  }

  const path = join(src, "project-observations.ts");
  const projector = `export function projectObservations(facts, policy) {
  const edges = [];
  const unknowns = [];
  for (const { kind, file, specifier, imported, exported, evidence } of facts.links) {
    if (kind === "dynamic-import") {
      if (specifier === null) unknowns.push({ file, reason: "dynamic-import-target", evidence });
      else if (INCLUDE_LITERAL) edges.push({ kind, file, specifier, imported: null, exported: null, evidence });
    } else if ((kind !== "named-reexport" || policy.namedReexports) && specifier !== null && imported !== null) {
      edges.push({ kind, file, specifier, imported, exported, evidence });
    }
  }
  return { provider: facts.provider, sourceEvidenceId: facts.sourceEvidenceId, edges, unknowns };
}\n`;

  async function revision(condition, message) {
    await writeFile(path, projector.replace("INCLUDE_LITERAL", condition));
    git("add", "src/project-observations.ts");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  }

  function run(args, expectedStatus = 0) {
    const result = ta(["--workspace", workspace, ...args]);
    assert.equal(result.status, expectedStatus, `${args[0]}: ${result.error?.message ?? (result.stderr || result.stdout)}`);
    if (expectedStatus !== 0) return result;
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  }

  async function admit(baseline, candidate, suite) {
    const trial = run(["code-trial", baseline, candidate]);
    assert.equal(trial.status, "eligible");
    assert.equal(trial.assertionRegressions, 0);
    const benchmark = run(["benchmark", "prepare", trial.runDirectory, suite]);
    await fixtureAnswers(benchmark);
    const decision = run(["promotion-check", trial.runDirectory, benchmark.runDirectory]);
    assert.equal(decision.status, "ready");
    return { trial, decision, receipt: run(["promote", decision.runDirectory]) };
  }

  git("init", "--quiet");
  const seed = await revision("false", "Seed projector");
  const candidate = await revision('specifier !== "./report-data.js"', "Report known dynamic import targets");
  git("checkout", "--quiet", "--detach", seed);

  const input = join(workspace, "benchmarks", "javascript-extra", "report-views");
  const before = run(["analyze", input]);
  assert.equal(before.edges.filter(({ kind }) => kind === "dynamic-import").length, 0);
  assert.equal(before.unknowns.length, 1);
  const first = await admit(seed, candidate, "javascript");
  const archivedReplay = await verifyArchivedTrial(first.trial, scratch, ta, installedPackage);
  const activeFirst = run(["release-status"]);
  assert.equal(activeFirst.status, "active");
  assert.equal(activeFirst.releaseId, first.receipt.releaseId);
  assert.match(activeFirst.runtimeSha256, /^[a-f0-9]{64}$/);
  const firstResult = run(["analyze", input]);
  assert.deepEqual(firstResult, before);

  // Round two adds a development occurrence separate from the held-out report-views document.
  const cases = join(workspace, "fixtures", "code-cases.json");
  const suite = await readJson(cases);
  const fixture = join(workspace, "fixtures", "development", "release-report");
  const occurrence = 'import("./report-data.js")';
  const source = `export const loadRelease = () => ${occurrence};\n`;
  await mkdir(fixture);
  await Promise.all([
    writeFile(join(fixture, "entry.js"), source),
    writeFile(join(fixture, "report-data.js"), "export const report = 'release';\n"),
  ]);
  suite.push({ id: "development-release-report", suite: "development", directory: "development/release-report",
    expected: [{ kind: "dynamic-import", file: "entry.js", specifier: "./report-data.js", imported: null,
      exported: null, source: occurrence, byteStart: source.indexOf(occurrence), byteEnd: source.indexOf(occurrence) + occurrence.length }],
    expectedUnknowns: [] });
  await writeFile(cases, json(suite));
  git("checkout", "--quiet", "--detach", candidate);
  const next = await revision("true", "Cover report-data without a specifier exception");
  git("checkout", "--quiet", "--detach", seed);
  const second = await admit(candidate, next, "javascript-extra");
  const secondResult = run(["analyze", input]);
  const secondEdges = secondResult.edges.filter(({ kind }) => kind === "dynamic-import");
  assert.equal(secondEdges.length, 2);
  assert.notEqual(secondEdges[0].evidence.byteStart, secondEdges[1].evidence.byteStart);
  assert.deepEqual(secondResult.unknowns, firstResult.unknowns);

  const rollback = run(["rollback"]);
  assert.equal(rollback.releaseId, first.receipt.releaseId);
  const restored = run(["analyze", input]);
  assert.deepEqual(restored, firstResult);

  const runtimeModule = join(installedPackage, "dist", "analyze.js");
  const runtimeSource = await readFile(runtimeModule, "utf8");
  let requalified;
  try {
    await writeFile(runtimeModule, runtimeSource + "\n");
    const drift = run(["analyze", input], 2);
    assert.equal(drift.stdout, "");
    assert.match(drift.stderr, /runtime.*(?:match|changed|differ)/i);
    assert.equal(run(["release-status"]).releaseId, first.receipt.releaseId);
    requalified = run(["requalify"]);
    assert.equal(requalified.status, "requalified");
    assert.notEqual(requalified.releaseId, first.receipt.releaseId);
    assert.deepEqual(run(["analyze", input]), firstResult);
  } finally {
    await writeFile(runtimeModule, runtimeSource);
  }
  const restoredRuntime = run(["rollback"]);
  assert.equal(restoredRuntime.releaseId, first.receipt.releaseId);
  assert.deepEqual(run(["analyze", input]), firstResult);
  return {
    knownAnswerFixtures: true,
    archivedReplay,
    firstReleaseId: first.receipt.releaseId,
    secondReleaseId: second.receipt.releaseId,
    firstRuntimeSha256: activeFirst.runtimeSha256,
    incumbentComparison: second.decision.incumbentComparison ?? second.decision.incumbent,
    knownOccurrences: [firstResult, secondResult, restored].map(({ edges }) =>
      edges.filter(({ kind }) => kind === "dynamic-import").length),
    rollbackReleaseId: rollback.releaseId,
    driftRejected: true,
    requalifiedReleaseId: requalified.releaseId,
    restoredRuntimeReleaseId: restoredRuntime.releaseId,
  };
}
