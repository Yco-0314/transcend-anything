import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { initializeStrategy } from "../src/strategy-release.ts";

const project = fileURLToPath(new URL("../", import.meta.url));

async function testProject(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ta-trial-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const entry of ["src", "fixtures", "package.json"]) {
    await cp(join(project, entry), join(directory, entry), { recursive: true });
  }
  await writeFile(join(directory, "policy.json"), '{"namedReexports":false}\n');
  await symlink(join(project, "node_modules"), join(directory, "node_modules"), "junction");
  await mkdir(join(directory, "bin"));
  await writeFile(join(directory, "bin", "codex"), "#!/bin/sh\nexit 76\n", { mode: 0o755 });
  return directory;
}

function cli(directory: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ["src/cli.ts", ...args], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, PATH: [join(directory, "bin"), process.env.PATH ?? ""].join(delimiter) },
    timeout: 120_000,
  });
  assert.ifError(result.error);
  return result;
}

test("replay evaluates the archived fixtures after the checkout fixtures change", async (t) => {
  const directory = await testProject(t);
  await writeFile(join(directory, "candidate.json"), '{"namedReexports":true}');
  const iteration = cli(directory, "iterate", "candidate.json");
  assert.equal(iteration.status, 0, iteration.stderr);
  const recorded = JSON.parse(iteration.stdout);

  await writeFile(join(directory, "fixtures", "cases.json"), "[]");
  const replay = cli(directory, "replay", recorded.runDirectory);
  assert.equal(replay.status, 0, replay.stderr);
  const actual = JSON.parse(replay.stdout);
  assert.equal(actual.reproduced, true);
  assert.equal(actual.casesSha256, recorded.casesSha256);
  assert.deepEqual(actual.baseline.map((item: { status: string }) => item.status),
    recorded.baseline.map((item: { status: string }) => item.status));
  assert.deepEqual(actual.candidate.map((item: { status: string }) => item.status),
    recorded.candidate.map((item: { status: string }) => item.status));

  const reportPath = join(recorded.runDirectory, "report.json");
  const archivedReport = await readFile(reportPath, "utf8");
  const alteredReport = JSON.parse(archivedReport);
  const recordedFailure = alteredReport.baseline.find((item: { pass: boolean }) => !item.pass);
  recordedFailure.assertionFailures[0].assertion = "changed-assertion";
  await writeFile(reportPath, JSON.stringify(alteredReport));
  const changedVerdict = cli(directory, "replay", recorded.runDirectory);
  assert.equal(changedVerdict.status, 2, changedVerdict.stderr);
  assert.match(changedVerdict.stderr, /replay outcome differs/i);
  await writeFile(reportPath, archivedReport);

  const archivedSource = join(recorded.runDirectory, "fixtures", "development", "named-import", "format.js");
  const source = await readFile(archivedSource, "utf8");
  await writeFile(archivedSource, source + "// archive changed\n");
  const changedInput = cli(directory, "replay", recorded.runDirectory);
  assert.equal(changedInput.status, 2, changedInput.stderr);
  assert.match(changedInput.stderr, /archive.*inputs/i);
  await writeFile(archivedSource, source);

  const archivedManifest = join(recorded.runDirectory, "fixtures", "cases.json");
  await writeFile(archivedManifest, "[]");
  const modified = cli(directory, "replay", recorded.runDirectory);
  assert.equal(modified.status, 2, modified.stderr);
  assert.match(modified.stderr, /archive.*manifest/i);
});

test("iterate evaluates the other boolean value deterministically", async (t) => {
  const directory = await testProject(t);
  const manifest = join(directory, "fixtures", "cases.json");
  const cases = JSON.parse(await readFile(manifest, "utf8"));
  for (const item of cases) {
    if (item.id === "named-reexport") item.suite = "holdout";
  }
  await writeFile(manifest, JSON.stringify(cases));
  const result = cli(directory, "iterate");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "eligible");
  assert.equal(report.candidateSource, "enumerated-policy");
  assert.equal(report.extraction.calls, report.baseline.length);
  const candidate = await readFile(join(report.runDirectory, "candidate.json"), "utf8");
  assert.deepEqual(JSON.parse(candidate), { namedReexports: true });
  const active = await readFile(join(directory, "policy.json"), "utf8");
  assert.deepEqual(JSON.parse(active), { namedReexports: false });
});

test("a failed evaluation still archives the chosen candidate", async (t) => {
  const directory = await testProject(t);
  const manifest = join(directory, "fixtures", "cases.json");
  const cases = JSON.parse(await readFile(manifest, "utf8"));
  cases[0].directory = "missing-case";
  await writeFile(manifest, JSON.stringify(cases));

  const result = cli(directory, "iterate");
  assert.equal(result.status, 2);
  const runs = await readdir(join(directory, "runs"));
  assert.equal(runs.length, 1);
  const run = join(directory, "runs", runs[0]);
  assert.equal(JSON.parse(await readFile(join(run, "report.json"), "utf8")).status, "invalid");
  assert.deepEqual(JSON.parse(await readFile(join(run, "candidate.json"), "utf8")), {
    namedReexports: true,
  });
});

async function installPolicyProposer(directory: string) {
  const trace = join(directory, "bin", "prompt.txt");
  await writeFile(join(directory, "bin", "codex"), [
    "#!/bin/sh",
    'while [ "$#" -gt 0 ]; do',
    '  if [ "$1" = "-o" ]; then',
    '    cat > "$(dirname "$0")/prompt.txt"',
    '    printf \'%s\' \'{"namedReexports":true}\' > "$2"',
    "    exit $?",
    "  fi",
    "  shift",
    "done",
    "exit 2",
    "",
  ].join("\n"), { mode: 0o755 });
  return trace;
}

test("the Codex proposal request is bound to the trial receipt", async (t) => {
  const directory = await testProject(t);
  const trace = await installPolicyProposer(directory);

  const result = cli(directory, "iterate", "--codex");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "eligible");
  const requestPath = join(report.runDirectory, "proposal-input.json");
  const requestBytes = await readFile(requestPath);
  const request = JSON.parse(requestBytes.toString("utf8"));
  assert.equal(request.prompt, await readFile(trace, "utf8"));
  assert.equal(report.proposal.strategy.order, "reported-first");
  assert.equal(report.proposal.strategy.releaseId, null);
  assert.equal(report.proposal.inputSha256, createHash("sha256").update(requestBytes).digest("hex"));

  const replayed = cli(directory, "replay", report.runDirectory);
  assert.equal(replayed.status, 0, replayed.stderr);
  assert.deepEqual(JSON.parse(replayed.stdout).proposal, report.proposal);
  await writeFile(requestPath, request.prompt);
  const changedRequest = cli(directory, "replay", report.runDirectory);
  assert.equal(changedRequest.status, 2, changedRequest.stderr);
  assert.match(changedRequest.stderr, /archive.*proposal request differs/i);
});

test("a cold Codex run uses only the failing source evidence selected by its active strategy", async (t) => {
  const directory = await testProject(t);
  const trace = await installPolicyProposer(directory);
  execFileSync("git", ["init", "-q"], { cwd: directory });
  const active = await initializeStrategy(directory, "failure-source-first");

  const result = cli(directory, "iterate", "--codex");
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, "eligible");
  assert.deepEqual(report.proposal.strategy, { ...active.strategy, releaseId: active.releaseId });
  assert.deepEqual(report.proposal.evidence, { id: "source-named-reexport", kind: "source" });
  const request = JSON.parse(await readFile(join(report.runDirectory, "proposal-input.json"), "utf8"));
  const actualPrompt = await readFile(trace, "utf8");
  assert.equal(request.prompt, actualPrompt);
  assert.equal(report.proposal.promptSha256, createHash("sha256").update(actualPrompt).digest("hex"));
  assert.equal(request.input.sourceEvidence.caseId, "named-reexport");
  assert.equal(request.input.sourceEvidence.links[0].kind, "named-reexport");
  assert.equal(request.input.sourceEvidence.links[0].exported, "render");
  assert.doesNotMatch(actualPrompt, /alias-reexport|holdout/);

  const next = cli(directory, "iterate", "--codex");
  assert.equal(next.status, 0, next.stderr);
  const nextReport = JSON.parse(next.stdout);
  const nextRequest = JSON.parse(await readFile(join(nextReport.runDirectory, "proposal-input.json"), "utf8"));
  assert.deepEqual(nextRequest.input, request.input);
  assert.equal(nextReport.proposal.promptSha256, report.proposal.promptSha256);
  assert.equal(nextRequest.prompt, request.prompt);
  assert.match(request.sourceEvidenceId, /^ev_[a-f0-9]{64}$/);
  assert.match(nextRequest.sourceEvidenceId, /^ev_[a-f0-9]{64}$/);
  assert.doesNotMatch(nextRequest.prompt, /ev_[a-f0-9]{64}/);
  assert.equal(nextReport.proposal.sourceEvidenceId, nextRequest.sourceEvidenceId);
  const evidenceBytes = await readFile(join(nextReport.runDirectory, "evidence", `${nextRequest.sourceEvidenceId}.json`), "utf8");
  assert.equal(JSON.parse(evidenceBytes).facts.sourceEvidenceId, nextRequest.sourceEvidenceId);
});
