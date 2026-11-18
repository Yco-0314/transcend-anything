import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));
const projection = "src/project-observations.ts";

async function repository(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "ta-code-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const path of ["src", "fixtures", "package.json"]) {
    await cp(join(project, path), join(cwd, path), { recursive: true });
  }
  await symlink(join(project, "node_modules"), join(cwd, "node_modules"), "junction");
  await writeFile(join(cwd, "policy.json"), '{"namedReexports":true}\n');

  const originalProjection = join(cwd, projection);
  // The test owns its candidate implementation and never edits the working project.
  await writeFile(originalProjection, `
    export function projectObservations(facts, policy) {
      const edges = [], unknowns = [];
      for (const link of facts.links) {
        const { kind, file, evidence, specifier, imported, exported } = link;
        if (kind === "dynamic-import") {
          if (specifier === null) unknowns.push({file, reason:"dynamic-import-target", evidence});
        } else if (kind === "import" || policy.namedReexports) {
          edges.push({kind, file, specifier, imported, exported, evidence});
        }
      }
      return {provider:facts.provider, sourceEvidenceId:facts.sourceEvidenceId, edges, unknowns};
    }
  `);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("config", "user.name", "TA test");
  git("config", "user.email", "ta-test@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("add", "src", "fixtures", "package.json", "policy.json");
  git("commit", "--quiet", "-m", "baseline");
  const baseline = git("rev-parse", "HEAD");
  const code = await readFile(originalProjection, "utf8");
  await writeFile(originalProjection, code.replace(
    'if (specifier === null) unknowns.push({file, reason:"dynamic-import-target", evidence});',
    'if (specifier === null) unknowns.push({file, reason:"dynamic-import-target", evidence}); else edges.push({kind, file, specifier, imported:null, exported:null, evidence});',
  ));
  git("add", projection);
  git("commit", "--quiet", "-m", "recognize literal dynamic import");
  const candidate = git("rev-parse", "HEAD");
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, ["src/cli.ts", ...args], {
      cwd, encoding: "utf8", timeout: 120_000,
    });
    assert.ifError(result.error);
    return result;
  };
  return { baseline, candidate, cli, git, cwd };
}

test("a one-file code candidate is compared and replayed from its archived projections", async (t) => {
  const { baseline, candidate, cli, cwd } = await repository(t);
  await writeFile(join(cwd, projection), `
    export function projectObservations() {}
    throw new Error("Working-tree projection loaded before evaluating commits");
  `);
  const assessed = cli("code-trial", baseline, candidate);
  assert.equal(assessed.status, 0, assessed.stderr);
  const report = JSON.parse(assessed.stdout);
  assert.equal(report.code.baselineCommit, baseline);
  assert.equal(report.code.candidateCommit, candidate);
  assert.equal(report.improvements, 2);
  assert.equal(report.assertionRegressions, 0);
  assert.equal(report.baselinePolicySha256, report.candidatePolicySha256);
  assert.equal(report.extraction.calls, report.baseline.length);
  assert.deepEqual(report.baseline.map((item: { sourceEvidenceId: string }) => item.sourceEvidenceId),
    report.candidate.map((item: { sourceEvidenceId: string }) => item.sourceEvidenceId));

  const benchmarkRoot = join(cwd, "benchmarks", "javascript-extra");
  const fixture = join(benchmarkRoot, "scene-on-demand");
  await mkdir(fixture, { recursive: true });
  const source = 'export const scene = () => import("./scene.js");\n';
  const byteStart = source.indexOf("import(");
  const byteEnd = source.indexOf(");") + 1;
  const expected = { kind: "dynamic-import", file: "entry.js", specifier: "./scene.js",
    imported: null, exported: null, byteStart, byteEnd };
  await Promise.all([
    writeFile(join(fixture, "entry.js"), source),
    writeFile(join(fixture, "scene.js"), "export const title = 'Scene';\n"),
    writeFile(join(benchmarkRoot, "cases.json"), JSON.stringify([
      { id: "scene-on-demand", directory: "scene-on-demand", expected: [expected] },
    ])),
  ]);
  const prepared = cli("benchmark", "prepare", report.runDirectory, "javascript-extra");
  assert.equal(prepared.status, 0, prepared.stderr);
  const benchmark = JSON.parse(prepared.stdout).runDirectory;
  const answerDirectory = join(benchmark, "answers", "scene-on-demand");
  const { byteStart: start, byteEnd: end, ...fact } = expected;
  const answer = JSON.stringify({ claims: [{ ...fact,
    evidence: { sha256: createHash("sha256").update(source).digest("hex"), byteStart: start, byteEnd: end },
  }] });
  await Promise.all([
    writeFile(join(answerDirectory, "raw.json"), answer),
    writeFile(join(answerDirectory, "projected.json"), answer),
    writeFile(join(benchmark, "report.json"), '{"status":"stale"}'),
  ]);

  const checked = cli("promotion-check", report.runDirectory, benchmark);
  assert.equal(checked.status, 0, checked.stderr);
  const decision = JSON.parse(checked.stdout);
  assert.equal(decision.status, "ready");
  assert.equal(decision.code.candidateCommit, candidate);
  assert.equal(decision.taskCount, 1);
  assert.equal(decision.schemaVersion, 2);
  assert.ok(decision.rawInputBytes > decision.projectedInputBytes);
  assert.deepEqual(Object.keys(decision.benchmarks[0].arms), ["raw", "projected"]);
  assert.equal(await readFile(join(benchmark, "report.json"), "utf8"), '{"status":"stale"}');
  assert.equal(JSON.parse(await readFile(join(decision.runDirectory, "decision.json"), "utf8")).status, "ready");
  assert.equal(await readFile(join(cwd, "policy.json"), "utf8"), '{"namedReexports":true}\n');

  const candidatePath = join(report.runDirectory, "candidate-projector.ts");
  const trialPath = join(report.runDirectory, "report.json");
  const protocolPath = join(benchmark, "protocol.json");
  const [originalCandidate, originalTrial, originalProtocol] = await Promise.all(
    [candidatePath, trialPath, protocolPath].map((path) => readFile(path, "utf8")),
  );
  const editedCandidate = originalCandidate + "// same behavior, different Git blob\n";
  const candidateSourceSha256 = createHash("sha256").update(editedCandidate).digest("hex");
  const editedTrial = JSON.parse(originalTrial);
  const editedProtocol = JSON.parse(originalProtocol);
  editedTrial.code.candidateSourceSha256 = candidateSourceSha256;
  editedProtocol.code.candidateSourceSha256 = candidateSourceSha256;
  await Promise.all([
    writeFile(candidatePath, editedCandidate), writeFile(trialPath, JSON.stringify(editedTrial)),
    writeFile(protocolPath, JSON.stringify(editedProtocol)),
  ]);
  const mismatchedGit = cli("promotion-check", report.runDirectory, benchmark);
  assert.equal(mismatchedGit.status, 2, mismatchedGit.stderr);
  assert.match(JSON.parse(mismatchedGit.stdout).reasons.join(" "), /Git revisions/i);
  await Promise.all([
    writeFile(candidatePath, originalCandidate), writeFile(trialPath, originalTrial),
    writeFile(protocolPath, originalProtocol),
  ]);

  const restoredProjector = await readFile(join(report.runDirectory, "baseline-projector.ts"), "utf8");
  await writeFile(join(cwd, projection), restoredProjector);
  await writeFile(join(cwd, "policy.json"), '{"namedReexports":false}\n');
  await writeFile(join(fixture, "entry.js"), 'export {title as caption} from "./scene.js";\n'
    + source + 'export const other = () => import("./scene.js");\n');
  const originalRuntime = cli("analyze", fixture);
  assert.equal(originalRuntime.status, 0, originalRuntime.stderr);
  assert.equal(JSON.parse(originalRuntime.stdout).edges.length, 0);

  const promoted = cli("promote", decision.runDirectory);
  assert.equal(promoted.status, 0, promoted.stderr);
  assert.equal(JSON.parse(promoted.stdout).status, "promoted");
  assert.equal(JSON.parse(cli("release-status").stdout).status, "active");
  const after = cli("analyze", fixture);
  assert.equal(after.status, 0, after.stderr);
  const activeKinds = JSON.parse(after.stdout).edges.map((edge: {kind: string}) => edge.kind).sort();
  assert.deepEqual(activeKinds, ["dynamic-import", "dynamic-import", "named-reexport"]);

  await writeFile(join(cwd, projection), 'throw new Error("Checkout changed after promotion");');
  const rollback = cli("rollback");
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.equal(JSON.parse(rollback.stdout).status, "rolled-back");
  const reverted = cli("analyze", fixture);
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.deepEqual(JSON.parse(reverted.stdout), JSON.parse(originalRuntime.stdout));

  await writeFile(join(cwd, "fixtures", "cases.json"), "[]");
  const replay = cli("replay", report.runDirectory);
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).reproduced, true);

  const projector = join(report.runDirectory, "candidate-projector.ts");
  await writeFile(projector, (await readFile(projector, "utf8")) + "// altered archive");
  const modified = cli("replay", report.runDirectory);
  assert.equal(modified.status, 2, modified.stderr);
  assert.match(modified.stderr, /projector sources differ/i);
});

test("a sealed code trial replays after moving into a directory without REA", async (t) => {
  const { baseline, candidate, cli, cwd } = await repository(t);
  const assessed = cli("code-trial", baseline, candidate);
  assert.equal(assessed.status, 0, assessed.stderr);
  const report = JSON.parse(assessed.stdout);

  const offline = await mkdtemp(join(tmpdir(), "ta-offline-trial-"));
  t.after(() => rm(offline, { recursive: true, force: true }));
  const archive = join(offline, "archive");
  await Promise.all([
    cp(join(cwd, "src"), join(offline, "src"), { recursive: true }),
    cp(join(cwd, "package.json"), join(offline, "package.json")),
    cp(report.runDirectory, archive, { recursive: true }),
  ]);
  function offlineReplay() {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { replayArchivedEvidence } from "./src/trial.ts";
      console.log(JSON.stringify(await replayArchivedEvidence(process.argv[1])));
    `, archive], { cwd: offline, encoding: "utf8", timeout: 60_000 });
    assert.ifError(result.error);
    return result;
  }
  const replay = offlineReplay();
  assert.equal(replay.status, 0, replay.stderr);
  const verdict = JSON.parse(replay.stdout);
  assert.equal(verdict.reproduced, true);
  assert.equal(verdict.evidenceSource, "archive");
  assert.equal(verdict.extraction.calls, 0);
  assert.equal(verdict.improvements, report.improvements);
  assert.deepEqual(verdict.regressedAssertions, report.regressedAssertions);
  assert.deepEqual(verdict.baseline, report.baseline);
  assert.deepEqual(verdict.candidate, report.candidate);

  const evidenceFile = join(archive, "evidence", `${report.candidate[0].sourceEvidenceId}.json`);
  const originalEvidence = await readFile(evidenceFile, "utf8");
  await writeFile(evidenceFile, originalEvidence + "\n");
  const modified = offlineReplay();
  assert.notEqual(modified.status, 0);
  assert.match(modified.stderr, /archive file does not match its digest: evidence\//i);
  await rm(evidenceFile);
  const missing = offlineReplay();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /archive file does not match its digest: evidence\//i);
  await writeFile(evidenceFile, originalEvidence);

  const evaluator = join(offline, "src", "evaluate.ts");
  const originalEvaluator = await readFile(evaluator, "utf8");
  await writeFile(evaluator, originalEvaluator + "\n");
  const changedEvaluator = offlineReplay();
  assert.notEqual(changedEvaluator.status, 0);
  assert.match(changedEvaluator.stderr, /archived evaluator identity differs/i);
  await writeFile(evaluator, originalEvaluator);

  const manifest = join(archive, "archive.json");
  const sealed = JSON.parse(await readFile(manifest, "utf8"));
  sealed.cases[0].baselineSha256 = "0".repeat(64);
  await writeFile(manifest, JSON.stringify(sealed));
  const changedOutput = offlineReplay();
  assert.notEqual(changedOutput.status, 0);
  assert.match(changedOutput.stderr, /archived projection output differs for case/i);
});

test("a code candidate that changes the evaluator is rejected before execution", async (t) => {
  const { baseline, cli, git, cwd } = await repository(t);
  await writeFile(join(cwd, "src", "evaluate.ts"), "throw new Error('must not run');");
  git("add", "src/evaluate.ts");
  git("commit", "--amend", "--quiet", "--no-edit");
  const tampered = git("rev-parse", "HEAD");
  // Run the unchanged controller from the working tree, while the candidate ref retains the added diff.
  await writeFile(join(cwd, "src", "evaluate.ts"), git("show", baseline + ":src/evaluate.ts"));
  const result = cli("code-trial", baseline, tampered);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /only change src\/project-observations\.ts/i);
});
